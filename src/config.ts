import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

import { RelayError } from './errors.js';

export interface State {
  readonly dir: string;
  readonly database: string;
  readonly socket: string;
  readonly keys: { readonly admin: Buffer; readonly adapter: Buffer };
}

// Keep the database alive until explicit release even if a caller drops
// the closure. A GC cycle must never silently make way for a second owner.
const held = new Map<State, DatabaseSync>();
const exclusive = { mode: 0o600, flag: 'wx', flush: true } as const;
const lockName = 'service.lock';

function check(condition: unknown, code = 'UNSAFE_STATE'): asserts condition {
  if (!condition) throw new RelayError(code);
}

function guarded<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof RelayError) throw error;
    throw new RelayError('UNSAFE_STATE');
  }
}

function userId(): number {
  const uid = process.getuid?.();
  check(uid !== undefined && (process.platform === 'darwin' || process.platform === 'linux'));
  return uid;
}

function absolute(path: string): string {
  check(isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path) && !path.split('/').includes('..'));
  let dir = resolve(path);
  // macOS exposes these two root-owned aliases even in os.tmpdir(). No
  // user-supplied symlink or other indirection is accepted in a state path.
  if (process.platform === 'darwin' && /^\/(tmp|var)\//.test(dir)) {
    const name = dir.split('/')[1];
    const alias = '/' + name;
    const stat = lstatSync(alias);
    if (stat.isSymbolicLink()) {
      check(stat.uid === 0 && resolve('/', readlinkSync(alias)) === '/private/' + name);
      dir = join('/private', dir);
    }
  }
  check(dir !== '/' && Buffer.byteLength(join(dir, 's.sock')) <= 103);
  return dir;
}

export function stateDir(): string {
  return guarded(() => {
    const custom = process.env.RELAY_HOME;
    if (custom !== undefined) return absolute(custom);
    if (process.platform === 'darwin') {
      return absolute(join(homedir(), 'Library', 'Application Support', 'RepoRelay'));
    }
    const base = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
    return absolute(join(base, 'repo-relay'));
  });
}

function inspect(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

/** Verify each parent before creating its child. A private leaf alone cannot
 * protect state if another account can replace its directory. */
export function directory(path: string, create: boolean): string {
  const dir = absolute(path);
  const uid = userId();
  let current = '/';
  for (const part of dir.slice(1).split('/')) {
    current = join(current, part);
    let stat = inspect(current);
    if (!stat && create) {
      mkdirSync(current, { mode: 0o700 });
      stat = lstatSync(current);
    }
    check(stat, 'STATE_MISSING');
    check(stat.isDirectory());
    if (current === dir) {
      check(stat.uid === uid && (stat.mode & 0o7777) === 0o700);
    } else {
      const trustedSticky = stat.uid === 0 && Boolean(stat.mode & 0o1000);
      // Darwin ships /Users as root:admin 0775.
      const macUsers =
        process.platform === 'darwin' &&
        current === '/Users' &&
        stat.uid === 0 &&
        stat.gid === 80 &&
        !(stat.mode & 0o002);
      check(
        (stat.uid === uid || stat.uid === 0) && (!(stat.mode & 0o022) || trustedSticky || macUsers),
      );
    }
    check(!inspect(join(current, '.git')));
  }
  return dir;
}

function privateEntry(stat: Stats, socket = false): void {
  check(socket ? stat.isSocket() : stat.isFile());
  check(stat.nlink === 1 && stat.uid === userId() && (stat.mode & 0o7777) === 0o600);
}

export function privateDatabase(path: string): void {
  // POSIX locks can vanish if a separate fd on the database is closed in
  // this process. Never open live SQLite files for ordinary file inspection.
  const stat = inspect(path);
  check(stat, 'STATE_MISSING');
  privateEntry(stat);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = inspect(path + suffix);
    if (sidecar) privateEntry(sidecar);
  }
}

function readKey(path: string): Buffer {
  const stat = inspect(path);
  check(stat, 'STATE_MISSING');
  privateEntry(stat);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    privateEntry(opened);
    check(opened.dev === stat.dev && opened.ino === stat.ino && opened.size === 32);
    const key = readFileSync(fd);
    check(key.length === 32);
    return key;
  } finally {
    closeSync(fd);
  }
}

function socketPath(dir: string): string {
  const path = join(dir, 's.sock');
  const endpoint = inspect(path);
  if (endpoint) privateEntry(endpoint, true);
  return path;
}

// Stdio clients need only the adapter key. Keep both it and the admin
// credentials out of accidental object spreads, JSON output and logs.
export function loadAdapterState(path: string): { socket: string; key: Buffer } {
  return guarded(() => {
    const dir = directory(path, false);
    const adapter = { socket: socketPath(dir), key: readKey(join(dir, 'adapter.key')) };
    return Object.defineProperty(adapter, 'key', { enumerable: false });
  });
}

export function loadState(path: string): State {
  return guarded(() => {
    const dir = directory(path, false);
    const database = join(dir, 'relay.sqlite');
    const socket = socketPath(dir);
    privateDatabase(database);
    privateDatabase(join(dir, lockName));
    const admin = readKey(join(dir, 'admin.key'));
    const adapter = readKey(join(dir, 'adapter.key'));
    check(!admin.equals(adapter));
    const state = { dir, database, socket, keys: { admin, adapter } };
    return Object.defineProperty(state, 'keys', { enumerable: false });
  });
}

export function initState(path: string): State {
  return guarded(() => {
    const dir = directory(path, true);
    check(readdirSync(dir).length === 0, 'STATE_EXISTS');
    // Each file creation is exclusive. On a crash, refuse a partial state
    // rather than overwriting evidence or issuing new keys for an old store.
    writeFileSync(join(dir, 'admin.key'), randomBytes(32), exclusive);
    writeFileSync(join(dir, 'adapter.key'), randomBytes(32), exclusive);
    writeFileSync(join(dir, lockName), '', exclusive);
    writeFileSync(join(dir, 'relay.sqlite'), '', exclusive);
    return loadState(dir);
  });
}

function verify(state: State): void {
  const actual = loadState(state.dir);
  check(
    state.database === actual.database &&
      state.socket === actual.socket &&
      state.keys.admin.equals(actual.keys.admin) &&
      state.keys.adapter.equals(actual.keys.adapter),
  );
}

/** A separate rollback-mode database gives us a kernel-released singleton
 * lock without holding a transaction open against the mailbox. */
export function lockState(state: State): () => void {
  return guarded(() => {
    verify(state);
    check(!held.has(state), 'BROKER_RUNNING');
    const db = new DatabaseSync(join(state.dir, lockName), { timeout: 0 });
    try {
      db.exec('PRAGMA trusted_schema=OFF; BEGIN EXCLUSIVE');
      check(db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete');
      held.set(state, db);
    } catch (error) {
      db.close();
      if ((error as { errcode?: number }).errcode === 5) throw new RelayError('BROKER_RUNNING');
      throw error;
    }
    return () =>
      guarded(() => {
        if (held.get(state) !== db) return;
        db.close();
        held.delete(state);
      });
  });
}

function currentLease(state: State): DatabaseSync {
  const db = held.get(state);
  check(db?.isTransaction);
  verify(state);
  return db;
}

export async function recoverSocket(state: State): Promise<void> {
  const lease = guarded(() => currentLease(state));
  const before = guarded(() => inspect(state.socket));
  if (!before) return;
  privateEntry(before, true);
  const refused = await new Promise<boolean>((finish) => {
    const socket = createConnection(state.socket);
    const done = (closed: boolean) => {
      socket.destroy();
      finish(closed);
    };
    socket.once('connect', () => done(false));
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED'));
    socket.setTimeout(250, () => done(false));
  });
  // Timeout, successful connection, or a different inode is ambiguous.
  check(refused, 'BROKER_RUNNING');
  guarded(() => {
    check(currentLease(state) === lease);
    const after = lstatSync(state.socket);
    privateEntry(after, true);
    check(before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs);
    unlinkSync(state.socket);
  });
}

function integrity(db: DatabaseSync): void {
  db.exec('PRAGMA trusted_schema=OFF');
  check(Number(db.prepare('PRAGMA page_count').get()?.page_count) > 0, 'BACKUP_FAILED');
  check(db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok', 'BACKUP_FAILED');
  check(!db.prepare('PRAGMA foreign_key_check').get(), 'BACKUP_FAILED');
}

export async function backupState(state: State): Promise<string> {
  const lease = guarded(() => currentLease(state));
  try {
    const stage = mkdtempSync(join(state.dir, '.backup-'));
    try {
      const copy = join(stage, 'snapshot.sqlite');
      writeFileSync(copy, '', exclusive);
      const source = new DatabaseSync(state.database, { readOnly: true });
      try {
        integrity(source);
        await backup(source, copy);
      } finally {
        source.close();
      }
      privateDatabase(copy);
      const snapshot = new DatabaseSync(copy, { readOnly: true });
      try {
        integrity(snapshot);
      } finally {
        snapshot.close();
      }
      check(lease === currentLease(state));
      const destination = join(state.dir, 'backup-' + randomUUID() + '.sqlite');
      // Publish only verified, closed snapshots. link() fails if the final
      // name already exists, unlike rename() on POSIX.
      linkSync(copy, destination);
      return destination;
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } catch {
    throw new RelayError('BACKUP_FAILED');
  }
}

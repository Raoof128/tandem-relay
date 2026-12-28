import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';

import {
  backupState,
  initState,
  loadAdapterState,
  loadState,
  lockState,
  recoverSocket,
  stateDir,
} from '../src/config.js';

function root(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-state-')));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function mode(path: string): number {
  return lstatSync(path).mode & 0o777;
}

test('state is private, fresh and distinct by role; init never overwrites it', (t) => {
  const path = join(root(t), 'parent', 'state');
  const s = initState(path);
  assert.equal(mode(s.dir), 0o700);
  assert.equal(mode(s.database), 0o600);
  assert.equal(s.keys.admin.length, 32);
  assert.equal(s.keys.adapter.length, 32);
  assert.ok(!s.keys.admin.equals(s.keys.adapter));
  assert.throws(() => initState(path), /STATE_EXISTS/);
  assert.deepEqual(loadState(path), s);
  chmodSync(path, 0o750);
  assert.throws(() => loadState(path), /UNSAFE_STATE/);
  chmodSync(path, 0o700);
  unlinkSync(s.database);
  assert.throws(() => loadState(path), /STATE_MISSING/);
  assert.equal(existsSync(s.database), false);
});

test('relative and oversized paths, Git checkouts and unsafe ancestors are rejected', (t) => {
  const parent = root(t);
  const env = process.env.RELAY_HOME;
  try {
    process.env.RELAY_HOME = 'relative';
    assert.throws(() => stateDir(), /UNSAFE_STATE/);
  } finally {
    if (env === undefined) delete process.env.RELAY_HOME;
    else process.env.RELAY_HOME = env;
  }
  assert.throws(() => initState(join(parent, 'ø'.repeat(60))), /UNSAFE_STATE/);
  const project = join(parent, 'project');
  mkdirSync(project);
  writeFileSync(join(project, '.git'), 'gitdir: elsewhere');
  const state = join(project, 'state');
  assert.throws(() => initState(state), /UNSAFE_STATE/);
  assert.equal(existsSync(state), false);
  const publicDir = join(parent, 'public');
  mkdirSync(publicDir);
  chmodSync(publicDir, 0o777);
  assert.throws(() => initState(join(publicDir, 'x')), /UNSAFE_STATE/);
  const link = join(parent, 'link');
  symlinkSync(parent, link);
  assert.throws(() => initState(join(link, 'state')), /UNSAFE_STATE/);
});

test('keys, sidecars and locks must be private regular files with a single link', (t) => {
  const s = initState(root(t));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const path = s.database + suffix;
    symlinkSync(s.database, path);
    assert.throws(() => loadState(s.dir), /UNSAFE_STATE/);
    unlinkSync(path);
  }
  const lock = join(s.dir, 'service.lock');
  chmodSync(lock, 0o644);
  assert.throws(() => lockState(s), /UNSAFE_STATE/);
  chmodSync(lock, 0o600);
  const admin = join(s.dir, 'admin.key');
  linkSync(admin, join(s.dir, 'extra'));
  assert.throws(() => loadState(s.dir), /UNSAFE_STATE/);
  unlinkSync(join(s.dir, 'extra'));
  writeFileSync(admin, s.keys.adapter);
  assert.throws(() => loadState(s.dir), /UNSAFE_STATE/);
  writeFileSync(admin, Buffer.alloc(31));
  assert.throws(() => loadState(s.dir), /UNSAFE_STATE/);
});

test('the adapter reads only its own key and credentials are excluded from JSON', (t) => {
  const s = initState(root(t));
  assert.ok(!JSON.stringify(s).includes('"keys"'));
  unlinkSync(join(s.dir, 'admin.key'));
  const adapter = loadAdapterState(s.dir);
  assert.equal(adapter.socket, s.socket);
  assert.deepEqual(adapter.key, s.keys.adapter);
  assert.ok(!JSON.stringify(adapter).includes('"key"'));
  assert.throws(() => loadState(s.dir), /STATE_MISSING/);
});

const config = new URL('../src/config.js', import.meta.url).href;

test('exclusive lease blocks same and other processes until release, including after inspection', (t) => {
  const s = initState(root(t));
  const release = lockState(s);
  const contender = () =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {loadState, lockState} from ${JSON.stringify(config)};
    try { lockState(loadState(process.argv[1]))(); }
    catch (e) { process.exitCode = e.code === 'BROKER_RUNNING' ? 27 : 28; }
  `,
        s.dir,
      ],
      { timeout: 5000 },
    ).status;
  try {
    assert.throws(() => lockState(loadState(s.dir)), /BROKER_RUNNING/);
    assert.equal(contender(), 27);
  } finally {
    release();
  }
  assert.equal(contender(), 0);
});

test('locked recovery refuses an active socket or a regular file and removes a verified orphan', async (t) => {
  const s = initState(root(t));
  await assert.rejects(recoverSocket(s));
  const release = lockState(s);
  try {
    writeFileSync(s.socket, 'keep', { mode: 0o600 });
    await assert.rejects(recoverSocket(s), /UNSAFE_STATE/);
    assert.equal(readFileSync(s.socket, 'utf8'), 'keep');
    unlinkSync(s.socket);
    const server = createServer((peer) => peer.destroy());
    try {
      server.listen(s.socket);
      await once(server, 'listening');
      chmodSync(s.socket, 0o600);
      await assert.rejects(recoverSocket(s), /BROKER_RUNNING/);
      assert.equal(lstatSync(s.socket).isSocket(), true);
    } finally {
      server.close();
      await once(server, 'close');
    }
  } finally {
    release();
  }
  // The disposable owner exits without closing its listening socket or SQLite lease.
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {loadState, lockState} from ${JSON.stringify(config)};
    import {createServer} from 'node:net';
    import {chmodSync} from 'node:fs';
    const state = loadState(process.argv[1]);
    lockState(state);
    createServer().listen(state.socket, () => {
      chmodSync(state.socket, 0o600);
      process.exit(0);
    });
  `,
      s.dir,
    ],
    { timeout: 5000, stdio: 'pipe' },
  );
  const releaseAgain = lockState(s);
  try {
    assert.equal(lstatSync(s.socket).isSocket(), true);
    await recoverSocket(s);
    assert.equal(existsSync(s.socket), false);
  } finally {
    releaseAgain();
  }
});

test('verified backups include committed WAL records, stay private and never overwrite', async (t) => {
  const s = initState(root(t));
  await assert.rejects(backupState(s));
  const release = lockState(s);
  const db = new DatabaseSync(s.database);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE test(id INTEGER); INSERT INTO test VALUES(5)');
    const first = await backupState(s);
    assert.equal(mode(first), 0o600);
    db.exec('INSERT INTO test VALUES(6)');
    const second = await backupState(s);
    assert.notEqual(first, second);
    for (const [path, count] of [
      [first, 1],
      [second, 2],
    ] as const) {
      const copy = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(copy.prepare('SELECT count(*) AS n FROM test').get()?.n, count);
      } finally {
        copy.close();
      }
    }
  } finally {
    db.close();
    release();
  }
});

test('damaged source fails closed, with no replacement', async (t) => {
  const s = initState(root(t));
  writeFileSync(s.database, 'malformed');
  const release = lockState(s);
  try {
    await assert.rejects(backupState(s), /BACKUP_FAILED/);
    assert.equal(readFileSync(s.database, 'utf8'), 'malformed');
  } finally {
    release();
  }
});

test('a backup cannot publish after its lock was handed over', async (t) => {
  const s = initState(root(t));
  const db = new DatabaseSync(s.database);
  try {
    db.exec('CREATE TABLE original(id INTEGER)');
  } finally {
    db.close();
  }
  const release = lockState(s);
  const pending = backupState(s);
  release();
  const releaseAgain = lockState(s);
  try {
    await assert.rejects(pending, /BACKUP_FAILED/);
  } finally {
    releaseAgain();
  }
});

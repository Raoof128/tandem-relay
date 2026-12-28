import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { RelayError } from './errors.js';

/** Private broker evidence. Only the declared branch may be displayed directly. */
export interface Scope {
  readonly kind: 'git' | 'directory';
  readonly root: string;
  readonly gitDir: string | null;
  readonly commonDir: string | null;
  readonly repository: string;
  readonly checkout: string;
  readonly branch: string;
  readonly caseSensitive: boolean;
  readonly seal: string;
}

const unsafeText = /[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\uFFFD]/u;

function requireSafe(value: unknown): asserts value {
  if (!value) throw new Error('SCOPE_UNVERIFIED');
}

function digest(...parts: unknown[]): string {
  return hash('sha256', JSON.stringify(parts));
}

function entry(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function identity(path: string): string {
  const stat = entry(path);
  requireSafe(stat && stat.isDirectory() && realpathSync.native(path) === path);
  return digest(path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs));
}

// Check the actual mount. Case sensitivity cannot be inferred from the OS.
function caseSensitive(path: string): boolean {
  while (dirname(path) !== path) {
    const name = basename(path);
    const alternate = name.replace(/[A-Za-z]/, (c) =>
      c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase(),
    );
    if (alternate !== name) {
      const a = entry(path);
      const b = entry(join(dirname(path), alternate));
      return !a || !b || a.dev !== b.dev || a.ino !== b.ino;
    }
    path = dirname(path);
  }
  // Conservatively merge potential conflicts if the volume cannot be probed.
  return false;
}

function checkDirectory(path: string): void {
  // Never approve the interior of Git's administration area as a plain folder.
  requireSafe(basename(path).toLowerCase() !== '.git');
  requireSafe(
    !(entry(join(path, 'HEAD')) && entry(join(path, 'objects')) && entry(join(path, 'refs'))),
  );
}

function gitRoot(cwd: string): string | null {
  for (let path = cwd; ; path = dirname(path)) {
    checkDirectory(path);
    const marker = entry(join(path, '.git'));
    if (marker) {
      requireSafe(marker.isFile() || marker.isDirectory());
      return path;
    }
    if (path === dirname(path)) return null;
  }
}

function git(cwd: string, ...args: string[]): string {
  // An inherited GIT_DIR, injected config or a project-provided git on PATH could
  // resolve an unrelated repository. No shell, optional locks or network access.
  const result = spawnSync(
    '/usr/bin/git',
    ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    {
      env: {
        PATH: '/usr/bin:/bin',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
      },
      timeout: 2_000,
      killSignal: 'SIGKILL',
      maxBuffer: 16_384,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  requireSafe(!result.error);
  if (args[0] === 'symbolic-ref' && result.status === 1) return '';
  requireSafe(result.status === 0 && result.stdout.endsWith('\n'));
  const line = result.stdout.slice(0, -1);
  requireSafe(line && !unsafeText.test(line));
  return line;
}

function branchName(cwd: string): string {
  const ref = git(cwd, 'symbolic-ref', '--quiet', '--no-recurse', 'HEAD');
  if (!ref) {
    const oid = git(cwd, 'rev-parse', '--verify', 'HEAD');
    requireSafe(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid));
    return 'detached:' + oid;
  }
  requireSafe(ref.startsWith('refs/heads/'));
  const name = ref.slice('refs/heads/'.length);
  requireSafe(name && [...name].length <= 100);
  return name;
}

function stamp(path: string): string | null {
  const stat = entry(path);
  if (!stat) return null;
  if (stat.isDirectory()) return identity(path);
  requireSafe(stat.isFile());
  return digest(
    path,
    String(stat.dev),
    String(stat.ino),
    String(stat.size),
    String(stat.ctimeNs),
    String(stat.mtimeNs),
  );
}

function snapshot(root: string, gitDir: string, commonDir: string): string {
  const head = stamp(join(gitDir, 'HEAD'));
  const marker = stamp(join(root, '.git'));
  requireSafe(head && marker);
  // With reftable, HEAD on disk is a static placeholder. The table index
  // changes at ref updates. Fence conservatively even for unrelated updates.
  const indexes = Array.from(new Set([gitDir, commonDir]), (dir) => {
    const tables = join(dir, 'reftable');
    return entry(tables) ? [identity(tables), stamp(join(tables, 'tables.list'))] : null;
  });
  return digest(
    identity(root),
    identity(gitDir),
    identity(commonDir),
    head,
    marker,
    indexes,
    stamp(join(gitDir, 'commondir')),
    stamp(join(gitDir, 'gitdir')),
    stamp(join(gitDir, 'config.worktree')),
    stamp(join(commonDir, 'config')),
  );
}

/** Resolve only an operator or host supplied cwd. This function does not grant access. */
export function resolveScope(cwd: string, allowDirectory = false): Scope {
  try {
    requireSafe(typeof cwd === 'string' && cwd && !unsafeText.test(cwd));
    const actual = realpathSync.native(cwd);
    requireSafe(!unsafeText.test(actual) && entry(actual)?.isDirectory());
    requireSafe(!actual.split('/').some((p) => p.toLowerCase() === '.git'));
    const root = gitRoot(actual);
    if (!root) {
      requireSafe(allowDirectory && actual !== dirname(actual));
      const seal = identity(actual);
      return {
        kind: 'directory',
        root: actual,
        gitDir: null,
        commonDir: null,
        repository: digest('directory', seal),
        checkout: digest('root', seal),
        branch: '(directory)',
        caseSensitive: caseSensitive(actual),
        seal,
      };
    }

    const initialMarker = stamp(join(root, '.git'));
    const resolveGit = (option: string): string => {
      const path = git(actual, 'rev-parse', '--path-format=absolute', option);
      requireSafe(isAbsolute(path));
      return realpathSync.native(path);
    };
    requireSafe(resolveGit('--show-toplevel') === root);
    const commonDir = resolveGit('--git-common-dir');
    const gitDir = resolveGit('--git-dir');
    const repository = digest('git', identity(commonDir));
    const checkout = digest(repository, identity(root), identity(gitDir));
    const seal = snapshot(root, gitDir, commonDir);
    const branch = branchName(actual);
    requireSafe(initialMarker === stamp(join(root, '.git')) && gitRoot(actual) === root);
    requireSafe(seal === snapshot(root, gitDir, commonDir));
    return {
      kind: 'git',
      root,
      gitDir,
      commonDir,
      repository,
      checkout,
      branch,
      caseSensitive: caseSensitive(join(root, '.git')),
      seal,
    };
  } catch {
    // Git diagnostics and filesystem exceptions may contain sensitive paths.
    throw new RelayError('SCOPE_UNVERIFIED');
  }
}

/** Cheap invalidation check on broker-owned evidence, including away-and-back switches.
 * A false result requires fresh resolution and operator revalidation. */
export function verifyScope(scope: Scope): boolean {
  try {
    const { root, gitDir, commonDir } = scope;
    if (scope.kind === 'directory') {
      return identity(root) === scope.seal && gitRoot(root) === null;
    }
    return !!gitDir && !!commonDir && snapshot(root, gitDir, commonDir) === scope.seal;
  } catch {
    return false;
  }
}

function components(path: string): string[] {
  requireSafe(
    typeof path === 'string' && path && path.trim() === path && Buffer.byteLength(path) <= 512,
  );
  requireSafe(!unsafeText.test(path) && !/[\\:*?\[\]{}]/u.test(path));
  const parts = path.split('/');
  for (const p of parts) {
    requireSafe(p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git');
  }
  return parts;
}

/** Normalized label for matching and advisory claims only. Never open this as a file. */
export function safePath(scope: Scope, path: string): string {
  try {
    const { root } = scope;
    const parts = components(path);
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const next = join(current, parts[i]);
      const item = entry(next);
      if (!item) {
        // The existing parent was already checked; use only lexical components beyond it.
        current = join(current, ...parts.slice(i));
        break;
      }
      current = realpathSync.native(next);
      const canonical = relative(root, current);
      components(canonical); // also rejects '..' as the first component
      const target = entry(current);
      requireSafe(target && (target.isDirectory() || (i === parts.length - 1 && target.isFile())));
      if (item.isSymbolicLink()) {
        // A link can jump directly into a child repository or a submodule's descendants.
        for (let dir = dirname(current); dir !== root; dir = dirname(dir)) {
          requireSafe(dir !== dirname(dir)); // fail closed on malformed persisted roots
          checkDirectory(dir);
          requireSafe(!entry(join(dir, '.git')));
        }
      }
      if (target.isDirectory()) {
        checkDirectory(current);
        requireSafe(!entry(join(current, '.git')));
      }
    }
    const label = relative(root, current);
    const key = scope.caseSensitive ? label : label.normalize('NFC').toLowerCase();
    components(key);
    return key;
  } catch {
    throw new RelayError('INVALID_PATH');
  }
}

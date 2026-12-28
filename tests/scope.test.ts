import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { resolveScope, safePath, verifyScope } from '../src/scope.js';

function directory(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay scope ')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    stdio: 'pipe',
    env: {
      PATH: '/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  });
}

function init(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'commit', '--allow-empty', '-m', 'Fixture');
  return dir;
}

test('canonical cwd, clones, linked worktrees and submodules have distinct boundaries', (t) => {
  const dir = directory(t);
  const app = init(join(dir, 'app'));
  git(dir, 'clone', app, 'first/app');
  git(dir, 'clone', app, 'second/app');
  git(app, 'worktree', 'add', '-b', 'fix', '../app other');
  git(app, '-c', 'protocol.file.allow=always', 'submodule', 'add', '../first/app', 'nested');
  mkdirSync(join(app, 'some folder'));
  symlinkSync(join(app, 'some folder'), join(dir, 'alias'));

  const main = resolveScope(app);
  const first = resolveScope(join(dir, 'first/app'));
  const second = resolveScope(join(dir, 'second/app'));
  const linked = resolveScope(join(dir, 'app other'));
  const child = resolveScope(join(app, 'nested'));
  assert.deepEqual(resolveScope(join(dir, 'alias')), main);
  assert.equal(main.branch, 'main');
  assert.equal(linked.branch, 'fix');
  assert.equal(main.repository, linked.repository);
  assert.equal(new Set([main, first, second, child].map((s) => s.repository)).size, 4);
  assert.equal(new Set([main, first, second, linked, child].map((s) => s.checkout)).size, 5);
  for (const item of [main, first, second, linked, child]) {
    assert.equal(verifyScope(JSON.parse(JSON.stringify(item))), true);
  }
  assert.throws(() => safePath(main, 'nested/new'));
  assert.equal(safePath(child, 'new'), 'new');
  symlinkSync(join(app, 'nested'), join(app, 'indirect'));
  assert.throws(() => safePath(main, 'indirect/new'));
});

test('Git overrides cannot redirect discovery; detached HEAD and branch changes fence access', (t) => {
  const dir = directory(t);
  const app = init(join(dir, 'app'));
  const other = init(join(dir, 'app-other'));
  const main = resolveScope(app);
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CONFIG_COUNT', 'PATH'];
  const saved = names.map((key) => [key, process.env[key]] as const);
  try {
    process.env.GIT_DIR = join(other, '.git');
    process.env.GIT_COMMON_DIR = join(other, '.git');
    process.env.GIT_WORK_TREE = other;
    process.env.GIT_CONFIG_COUNT = 'incorrect';
    process.env.PATH = dir;
    assert.deepEqual(resolveScope(join(app, '.')), main);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  git(app, 'switch', '-c', 'fix');
  assert.equal(verifyScope(main), false);
  const fix = resolveScope(app);
  assert.equal(fix.checkout, main.checkout);
  assert.equal(fix.branch, 'fix');
  git(app, 'switch', '--detach');
  assert.equal(verifyScope(fix), false);
  const detached = resolveScope(app);
  assert.match(detached.branch, /^detached:[a-f0-9]{40,64}$/);
  assert.equal(verifyScope(detached), true);
  git(app, 'switch', 'main');
  assert.equal(verifyScope(main), false);
  assert.equal(verifyScope(detached), false);
});

test('an explicit directory grant cannot silently become a repository or new root', (t) => {
  const dir = directory(t);
  const name = join(dir, 'plain folder');
  mkdirSync(name);
  assert.throws(() => resolveScope(name), /^RelayError: SCOPE_UNVERIFIED$/);
  const approved = resolveScope(name, true);
  assert.equal(approved.kind, 'directory');
  assert.equal(approved.branch, '(directory)');
  assert.equal(verifyScope(approved), true);
  mkdirSync(join(name, 'sub'));
  assert.notEqual(resolveScope(join(name, 'sub'), true).checkout, approved.checkout);
  renameSync(name, join(dir, 'moved'));
  mkdirSync(name);
  assert.equal(verifyScope(approved), false);
  assert.notEqual(resolveScope(name, true).checkout, approved.checkout);
  const replacement = resolveScope(name, true);
  git(dir, 'init', '-b', 'main');
  assert.equal(verifyScope(replacement), false);
  assert.equal(resolveScope(name, true).root, dir);
  writeFileSync(join(name, '.git'), 'gitdir: missing');
  assert.throws(() => resolveScope(name, true), /^RelayError: SCOPE_UNVERIFIED$/);
  assert.throws(() => resolveScope(join(dir, '.git'), true), /^RelayError: SCOPE_UNVERIFIED$/);
  assert.throws(() => resolveScope(join(dir, 'missing'), true), /^RelayError: SCOPE_UNVERIFIED$/);
});

test('replacement of Git metadata at the same path invalidates a previous checkout', (t) => {
  const app = init(join(directory(t), 'app'));
  const old = resolveScope(app);
  renameSync(join(app, '.git'), join(app, 'saved'));
  git(app, 'init', '-b', 'main');
  const current = resolveScope(app);
  assert.equal(verifyScope(old), false);
  assert.notEqual(current.repository, old.repository);
  assert.notEqual(current.checkout, old.checkout);
  assert.throws(() => resolveScope(join(app, 'saved'), true));
});

test('relative paths respect filesystem case and symlink parents for new files', (t) => {
  const dir = directory(t);
  const app = init(join(dir, 'app'));
  const other = init(join(dir, 'app-copy'));
  mkdirSync(join(app, 'src'));
  writeFileSync(join(app, 'src', 'file'), 'fixture');
  symlinkSync('src', join(app, 'alias'));
  symlinkSync(other, join(app, 'outside'));
  symlinkSync('../missing', join(app, 'dangling'));
  symlinkSync('.git', join(app, 'metadata'));
  symlinkSync('loop', join(app, 'loop'));
  const scope = resolveScope(app);
  assert.equal(safePath(scope, 'alias/folder/new file'), 'src/folder/new file');
  assert.equal(safePath(scope, 'src/A.ts'), scope.caseSensitive ? 'src/A.ts' : 'src/a.ts');
  assert.equal(safePath(scope, '.github/draft.md'), '.github/draft.md');
  for (const candidate of [
    '',
    ' ',
    '/',
    'file/',
    'a//b',
    'a/./b',
    'a/../b',
    '..',
    '../app-copy',
    'a\\..\\b',
    'C:/a',
    '.git/config',
    'src/.GIT/HEAD',
    'metadata/HEAD',
    'x/*',
    'x?[i]',
    'x/{a,b}',
    'x\0',
    'a\u202e',
    'x\n',
    'x\u001b',
    'outside/new',
    'dangling/new',
    'loop',
    'src/file/child',
    '😀'.repeat(129),
  ]) {
    assert.throws(() => safePath(scope, candidate), /^RelayError: INVALID_PATH$/, candidate);
  }
  assert.equal(verifyScope(scope), true);
});

test('worktree redirects and metadata symlinks cannot substitute a different checkout', (t) => {
  const dir = directory(t);
  const app = init(join(dir, 'app'));
  const other = init(join(dir, 'app-other'));
  const main = resolveScope(app);
  git(app, 'config', 'core.worktree', other);
  assert.equal(verifyScope(main), false);
  assert.throws(() => resolveScope(app, true));
  renameSync(join(app, '.git'), join(app, 'saved'));
  symlinkSync(join(other, '.git'), join(app, '.git'));
  assert.throws(() => resolveScope(app, true));
});

test('a reftable switch must fence access even when the HEAD file is unchanged', (t) => {
  const dir = directory(t);
  try {
    git(dir, 'init', '--ref-format=reftable', '-b', 'main');
  } catch {
    t.skip('This Git build lacks reftable support');
    return;
  }
  const main = resolveScope(dir);
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/next');
  assert.equal(verifyScope(main), false);
  assert.equal(resolveScope(dir).branch, 'next');
});

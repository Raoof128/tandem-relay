import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claudeInventory, codexInventory, type CodexListRequest } from '../src/adapters/catalog.js';
import { resolveScope } from '../src/scope.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rr-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'app main');
  mkdirSync(checkout);
  const scope = resolveScope(checkout, true);
  const nested = join(scope.root, 'unit');
  mkdirSync(nested);
  return { scope, nested };
}

test('Codex preserves independent filters, cursors and loaded IDs on the same owner', async (t) => {
  const { scope, nested } = fixture(t);
  const first = randomUUID(),
    fork = randomUUID(),
    outside = randomUUID();
  const row = {
    id: first,
    sessionId: first,
    name: 'PRIVATE_TITLE',
    preview: 'PRIVATE_USER_PROMPT',
    cwd: scope.root,
    source: 'appServer',
    parentThreadId: null,
    status: { type: 'idle' },
  };
  const calls: CodexListRequest[] = [];
  const inventory = await codexInventory(
    scope,
    (request) => {
      calls.push(request);
      if (request.method === 'thread/loaded/list') {
        return request.params.cursor
          ? { data: [first], nextCursor: null }
          : { data: [outside], nextCursor: 'L' };
      }
      return request.params.cursor
        ? { data: [row, { ...row, id: fork, forkedFromId: first, cwd: nested }], nextCursor: null }
        : {
            data: [
              row,
              { ...row, id: outside, cwd: scope.root + '2' },
              { ...row, id: randomUUID(), parentThreadId: first },
              { ...row, id: randomUUID(), source: 'unknown' },
            ],
            nextCursor: 'T',
          };
    },
    ['unit'],
  );
  const filter = {
    currentAccountOnly: true,
    useStateDbOnly: true,
    archived: false,
    limit: 50,
    cwd: [scope.root, nested],
    sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
  };
  assert.deepEqual(
    calls.filter((x) => x.method === 'thread/list').map((x) => x.params),
    [filter, { ...filter, cursor: 'T' }],
  );
  assert.deepEqual(
    calls.filter((x) => x.method === 'thread/loaded/list').map((x) => x.params),
    [{ limit: 50 }, { limit: 50, cursor: 'L' }],
  );
  assert.ok(inventory.complete && inventory.ambiguous);
  assert.equal(inventory.matches.length, 2);
  assert.equal(inventory.listedAndLoaded(first), true);
  for (const invalid of [outside, fork]) assert.equal(inventory.listedAndLoaded(invalid), false);
  for (const match of inventory.matches) {
    assert.equal(match.availability, 'not connected');
    assert.deepEqual(Object.keys(match).sort(), ['alias', 'availability', 'provider']);
  }
  for (const sensitive of [scope.root, first, fork, outside, 'PRIVATE', 'target']) {
    assert.equal(JSON.stringify(inventory).includes(sensitive), false);
  }
});

test('Codex refuses incomplete pages, malformed cursors and cycles without trusting the first hit', async (t) => {
  const { scope } = fixture(t);
  const row = {
    id: randomUUID(),
    source: 'cli',
    parentThreadId: null,
    cwd: scope.root,
    status: { type: 'idle' },
  };
  for (const damaged of [
    { data: [row] },
    { data: [row], nextCursor: 'cycle' },
    { data: [row], nextCursor: 5 },
    { data: Array(51).fill(row), nextCursor: null },
  ]) {
    let calls = 0;
    const result = await codexInventory(scope, () => {
      calls++;
      return damaged;
    });
    assert.ok(calls <= 3);
    assert.ok(!result.complete && result.ambiguous);
    assert.equal(result.listedAndLoaded(row.id), false);
  }
});

test('Claude never uses a shell job, short ID, unrelated path or optional title as a session UUID', async (t) => {
  const { scope, nested } = fixture(t);
  const sessionId = randomUUID();
  const row = {
    cwd: scope.root,
    name: 'PRIVATE',
    kind: 'interactive',
    startedAt: 1,
    pid: 99,
    status: 'idle',
    sessionId,
  };
  const inventory = await claudeInventory(scope, (argv) => {
    assert.deepEqual(argv, ['agents', '--json', '--cwd', scope.root]);
    return [
      row,
      { ...row, sessionId: sessionId.toUpperCase() },
      { ...row, sessionId: undefined, id: 'short' },
      { ...row, sessionId: randomUUID(), cwd: nested },
      { ...row, sessionId: randomUUID(), kind: 'shell' },
      { ...row, sessionId: randomUUID(), cwd: scope.root + 'x' },
      { kind: 'background', state: 'blocked', cwd: scope.root, startedAt: 2, sessionId: randomUUID() },
      ...['failed', 'done', 'stopped'].map((state) => ({
        ...row,
        sessionId: randomUUID(),
        kind: 'background',
        state,
      })),
    ];
  });
  assert.equal(inventory.matches.length, 3);
  assert.equal(inventory.ambiguous, true);
  assert.ok(
    inventory.matches.every((x) => x.availability === 'not connected' && x.provider === 'claude'),
  );
  for (const secret of [sessionId, scope.root, 'PRIVATE', 'short', 'target']) {
    assert.equal(JSON.stringify(inventory).includes(secret), false);
  }
});

test('The inventory fails closed on an unknown shape, transport loss, moved root or escaped nested path', async (t) => {
  const { scope } = fixture(t);
  for (const input of [{}, null, 1, Array(1001).fill({})]) {
    const result = await claudeInventory(scope, () => input);
    assert.ok(!result.complete && result.ambiguous && !result.matches.length);
  }
  const failed = await codexInventory(scope, () => {
    throw new Error('sensitive path');
  });
  assert.ok(!failed.complete && failed.ambiguous);
  const escape = join(scope.root, 'escape');
  symlinkSync(tmpdir(), escape);
  let requests = 0;
  for (const path of ['escape', '..', 'missing']) {
    const result = await codexInventory(scope, () => {
      requests++;
    }, [path]);
    assert.ok(!result.complete && !result.matches.length);
  }
  assert.equal(requests, 0);
  const stale = await claudeInventory(scope, () => {
    renameSync(scope.root, scope.root + '-moved');
    return [{ kind: 'interactive', cwd: scope.root, startedAt: 5, sessionId: randomUUID() }];
  });
  assert.ok(!stale.complete && !stale.matches.length);
});

test('Loaded status never supersedes a missing account result, conflicting status or moved nested directory', async (t) => {
  const { scope, nested } = fixture(t);
  const id = randomUUID(),
    other = randomUUID();
  const idle = { id, cwd: nested, source: 'vscode', parentThreadId: null, status: { type: 'idle' } };
  const input = (request: CodexListRequest) => ({
    data:
      request.method === 'thread/loaded/list'
        ? [id, other]
        : [idle, { ...idle, status: { type: 'systemError' } }, idle],
    nextCursor: null,
  });
  const inventory = await codexInventory(scope, input, ['unit']);
  assert.equal(inventory.matches.length, 1);
  assert.equal(inventory.listedAndLoaded(id), false);
  assert.equal(inventory.listedAndLoaded(other), false);
  let count = 0;
  const moved = await codexInventory(scope, () => {
    count++;
    if (count === 1) renameSync(nested, nested + '-moved');
    return { data: [idle], nextCursor: count === 1 ? 'next' : null };
  }, ['unit']);
  assert.equal(count, 1);
  assert.ok(!moved.complete && !moved.matches.length);
});

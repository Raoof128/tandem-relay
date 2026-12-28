import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RelayError } from '../src/errors.js';
import { Queue } from '../src/existing/queue.js';
import { claudeProfile } from '../src/managed/hosts.js';

function fixture(t: TestContext, automatic = true) {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'td-rearm-'));
  const openQueues: Queue[] = [];
  let now = 1_800_000_000_000;
  const open = () => {
    const db = new Queue(join(cwd, 'state'), () => now);
    openQueues.push(db);
    return db;
  };
  t.after(() => {
    for (const db of openQueues) db.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const q = open();
  const pair = q.add({
    cwd,
    seal: randomUUID(),
    codex: randomUUID(),
    claude: randomUUID(),
    cxProfile: randomUUID(),
    clProfile: randomUUID(),
    socket: join(cwd, 'daemon.sock'),
    pin: (automatic ? 'desktop:auto:' : 'desktop:') + 'a'.repeat(64),
    watch: 1,
  });
  const nonce = q.watch(pair);
  return { cwd, q, pair, nonce, open, sleep: (ms = 240000) => (now += ms) };
}

test('after sleep only a reverified automatic owner can rotate its expired watch', async (t) => {
  const { cwd, q, pair, nonce, open, sleep } = fixture(t);
  sleep();
  const other = open();
  assert.equal(other.list(cwd)[0].watch_until, null);
  const id = other.enqueue(pair, 'claude', 'Question', randomUUID());
  other.reserve(id);
  assert.equal(q.renewWatch(pair, nonce), false);
  assert.throws(() => q.reserve(id, nonce), { code: 'WATCH_ENDED' });
  await assert.rejects(
    q.resumeWatch(pair, nonce, async () => {
      throw new RelayError('HOST_CHECK_FAILED');
    }),
    { code: 'HOST_CHECK_FAILED' },
  );
  assert.equal(other.ownsWatch(pair, nonce), false);
  let verified = false;
  const fresh = await q.resumeWatch(pair, nonce, async () => {
    verified = true;
  });
  assert.ok(verified && fresh && fresh !== nonce);
  q.stopWatching(pair, nonce);
  assert.equal(other.ownsWatch(pair, fresh), true);
  assert.ok(q.reserve(id, fresh)?.attempt);
  assert.equal(other.reserve(id, fresh), undefined);
});

test('replacement or revocation during recovery wins over the suspended owner', async (t) => {
  for (const unpair of [false, true]) {
    const { q, pair, nonce, open, sleep } = fixture(t);
    sleep();
    const other = open();
    let replacement: string | undefined;
    const next = await q.resumeWatch(pair, nonce, async () => {
      if (unpair) other.unpair(pair);
      else replacement = other.watch(pair);
    });
    assert.equal(next, undefined);
    assert.equal(q.ownsWatch(pair, nonce), false);
    if (unpair) assert.throws(() => q.get(pair), { code: 'PAIR_INACTIVE' });
    else assert.ok(replacement && q.ownsWatch(pair, replacement));
  }
});

test('an expired job stays expired after sleep and cannot trigger a fresh wake', async (t) => {
  const { q, pair, nonce, sleep } = fixture(t);
  const id = q.enqueue(pair, 'claude', 'Old', randomUUID());
  q.reserve(id);
  sleep(900000);
  assert.equal(q.waitingMail(pair), undefined);
  const next = await q.resumeWatch(pair, nonce, async () => {});
  assert.ok(next);
  assert.equal(q.reserve(id, next), undefined);
  assert.equal(q.job(id).phase, 'expired');
  assert.equal(q.job(id).attempt, null);
});

test('live, replaced, stopped and legacy watches never enter automatic recovery', async (t) => {
  const deny = async () => assert.fail('Unexpected owner check');
  for (const auto of [true, false]) {
    const { q, pair, nonce, sleep } = fixture(t, auto);
    assert.equal(await q.resumeWatch(pair, nonce, deny), undefined);
    sleep();
    if (!auto) assert.equal(await q.resumeWatch(pair, nonce, deny), undefined);
    const next = q.watch(pair);
    sleep();
    assert.equal(await q.resumeWatch(pair, nonce, deny), undefined);
    q.stopWatching(pair, next);
    assert.equal(await q.resumeWatch(pair, next, deny), undefined);
  }
});

test('transient launch failures stay distinct from invalid Claude login evidence', async () => {
  const cwd = process.cwd();
  await assert.rejects(claudeProfile(join(cwd, 'missing-' + randomUUID()), cwd), {
    code: 'HOST_CHECK_FAILED',
  });
  await assert.rejects(claudeProfile('/bin/echo', cwd), { code: 'CLAUDE_LOGIN_REQUIRED' });
});

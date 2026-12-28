import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Queue, destination, terminal, type Binding } from '../src/existing/queue.js';
import { DAY } from '../src/store.js';

const epoch = 1_800_000_000_000;
const minute = 60_000;
const ttl = 15 * minute;
const prefix = join(realpathSync('/tmp'), 'td-queue-');
const now = () => epoch;

function fixture(t: TestContext) {
  const root = mkdtempSync(prefix);
  const dir = join(root, 'delivery');
  const cwd = join(root, 'project');
  mkdirSync(cwd, { mode: 0o700 });
  let clock = epoch;
  const clients = new Set<Queue>();
  function close(q: Queue) {
    clients.delete(q);
    q.close();
  }
  t.after(() => {
    try {
      for (const q of clients) close(q);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 2 });
    }
  });
  const open = () => {
    const q = new Queue(dir, () => clock);
    clients.add(q);
    return q;
  };
  const bind = (changes: Partial<Binding> = {}): Binding => ({
    cwd,
    seal: randomUUID(),
    codex: randomUUID(),
    claude: randomUUID(),
    cxProfile: randomUUID(),
    clProfile: randomUUID(),
    socket: null,
    pin: null,
    watch: 0,
    ...changes,
  });
  return { root, dir, cwd, bind, open, close, advance: (ms: number) => (clock += ms) };
}

function reserve(q: Queue, id: string, nonce?: string) {
  const r = q.reserve(id, nonce);
  assert.ok(r && 'job' in r && r.job && r.attempt);
  assert.equal(r.job.id, id);
  assert.equal(r.job.phase, 'running');
  assert.equal(r.job.attempt, r.attempt);
  assert.equal(destination(r.job), r.host);
  return r;
}

// Both children open separate connections before the barrier. Keep each
// process alive after its transaction so that we can kill the actual owner
// before it records a model response, without ever contacting a provider.
async function worker() {
  const cwd = process.cwd();
  assert.ok(cwd.startsWith(prefix) && cwd.length === prefix.length + 6);
  const q = new Queue(join(cwd, 'delivery'), now);
  const start = once(process, 'message');
  process.send!('ready');
  const [id] = await start;
  assert.equal(typeof id, 'string');
  const result = q.reserve(id);
  process.on('message', () => process.exit(1));
  process.send!(result?.attempt ?? null);
}
async function race(root: string, id: string) {
  const children: ChildProcess[] = [];
  const signal = AbortSignal.timeout(12_000);
  const receive = (child: ChildProcess) =>
    once(child, 'message', { signal }).then(([message]) => message);
  try {
    const ready = [];
    for (let i = 0; i < 2; i++) {
      const child = fork(new URL(import.meta.url), ['reserve'], {
        cwd: root,
        env: { HOME: root },
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      children.push(child);
      ready.push(receive(child));
    }
    assert.deepEqual(await Promise.all(ready), ['ready', 'ready']);
    const result = Promise.all(children.map(receive));
    for (const child of children) child.send(id);
    const claims = await result;
    const winners = claims.filter((value) => typeof value === 'string');
    assert.equal(winners.length, 1);
    assert.ok(claims.includes(null));
    return winners[0] as string;
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode) return;
        const exit = once(child, 'close');
        child.kill('SIGKILL');
        await exit;
      }),
    );
  }
}

if (process.send && process.argv[2] === 'reserve') {
  await worker();
} else {
  for (const target of ['codex', 'claude'] as const) {
    test(
      'an existing ' + target + ' conversation returns one stored answer and a separate seen receipt',
      (t) => {
        const f = fixture(t),
          first = f.open();
        const pair = first.add(f.bind()),
          key = randomUUID();
        const id = first.enqueue(pair, target, 'One question', key);
        assert.equal(first.pending(pair)?.phase, 'queued');
        assert.equal(first.job(id).seen, null);
        f.close(first);
        const second = f.open();
        const outgoing = reserve(second, id);
        assert.equal(outgoing.host, target);
        assert.equal(outgoing.job.question, 'One question');
        assert.throws(() => second.finish(id, outgoing.attempt, 'Bearer invalid'), {
          code: 'INVALID_ARGUMENT',
        });
        f.advance(123);
        const queued = second.finish(id, outgoing.attempt, 'One answer');
        assert.equal(queued.phase, 'queued');
        assert.equal(queued.answer, 'One answer');
        assert.equal(queued.delivered, epoch + 123);
        assert.equal(queued.seen, null);
        assert.equal(queued.attempt, null);
        f.close(second);
        const third = f.open();
        const returning = reserve(third, id);
        assert.equal(returning.host, target === 'codex' ? 'claude' : 'codex');
        assert.notEqual(returning.attempt, outgoing.attempt);
        assert.throws(() => third.finish(id, outgoing.attempt), { code: 'REVOKED' });
        assert.throws(() => third.finish(id, returning.attempt, 'extra reply'), {
          code: 'INVALID_ARGUMENT',
        });
        f.advance(12);
        const done = third.finish(id, returning.attempt);
        assert.equal(done.seen, epoch + 135);
        assert.equal(done.phase, 'done');
        assert.ok(terminal(done.phase));
        assert.equal(third.pending(pair), undefined);
        assert.equal(third.enqueue(pair, target, 'One question', key), id);
        assert.equal(third.reserve(id), undefined);
        assert.throws(() => third.cancel(id), { code: 'ALREADY_FINISHED' });
      },
    );
  }
  test('the retry key covers the exact direction, body and return policy', (t) => {
    const f = fixture(t),
      q = f.open(),
      peer = f.open(),
      pair = q.add(f.bind()),
      key = randomUUID();
    const id = q.enqueue(pair, 'codex', '  Question  ', key);
    assert.equal(peer.enqueue(pair, 'codex', 'Question', key), id);
    assert.throws(() => peer.enqueue(pair, 'codex', 'Other', key), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.throws(() => peer.enqueue(pair, 'claude', 'Question', key), {
      code: 'IDEMPOTENCY_CONFLICT',
    });
    assert.throws(() => peer.enqueue(pair, 'codex', 'Question', key, true), {
      code: 'IDEMPOTENCY_CONFLICT',
    });
    assert.throws(() => peer.enqueue(pair, 'codex', 'Question', randomUUID()), { code: 'PAIR_BUSY' });
    assert.equal(q.job(id).question, 'Question');
  });
  test('rejects invalid keys, empty text, unsafe content and excessive bytes before creating work', (t) => {
    const f = fixture(t),
      q = f.open(),
      pair = q.add(f.bind());
    for (const key of ['', 'short', ' '.repeat(20), 'x'.repeat(129)])
      assert.throws(() => q.enqueue(pair, 'claude', 'Question', key), { code: 'INVALID_ARGUMENT' });
    for (const text of ['  ', 'Bearer example', 'test\u0000value', '💡'.repeat(2049)])
      assert.throws(() => q.enqueue(pair, 'codex', text, randomUUID()), { code: 'INVALID_ARGUMENT' });
    assert.equal(q.pending(pair), undefined);
  });
  test('a caller waiting locally gets an answer without a second wake or fabricated seen time', (t) => {
    const f = fixture(t),
      q = f.open(),
      pair = q.add(f.bind());
    const id = q.enqueue(pair, 'claude', 'Question', randomUUID(), true);
    const done = q.finish(id, reserve(q, id).attempt, 'Answer');
    assert.equal(done.phase, 'done');
    assert.equal(done.answer, 'Answer');
    assert.equal(done.delivered, epoch);
    assert.equal(done.seen, null);
    assert.equal(q.reserve(id), undefined);
  });
  test('cancellation fences a claimed request and suppresses an answer awaiting delivery', (t) => {
    const f = fixture(t),
      q = f.open(),
      other = f.open(),
      pair = q.add(f.bind());
    const id = q.enqueue(pair, 'codex', 'Question', randomUUID());
    const { attempt } = reserve(q, id);
    other.cancel(id);
    assert.equal(q.job(id).phase, 'uncertain');
    assert.equal(q.job(id).reason, 'CANCELLED');
    assert.throws(() => q.active(id, attempt), { code: 'REVOKED' });
    assert.throws(() => q.notified(id, attempt), { code: 'REVOKED' });
    assert.throws(() => q.finish(id, attempt, 'late'), { code: 'REVOKED' });
    q.failed(id, attempt, 'LATE_ERROR');
    assert.equal(other.job(id).reason, 'CANCELLED');
    const second = q.enqueue(pair, 'claude', 'Another', randomUUID());
    q.finish(second, reserve(q, second).attempt, 'Stored');
    other.cancel(second);
    assert.equal(q.job(second).phase, 'cancelled');
    assert.equal(q.job(second).seen, null);
    assert.equal(q.reserve(second), undefined);
  });
  test(
    'two worker processes claim one leg once and an interrupted reservation cannot replay',
    { timeout: 20000 },
    async (t) => {
      const f = fixture(t),
        q = f.open(),
        pair = q.add(f.bind());
      const id = q.enqueue(pair, 'claude', 'Question', randomUUID());
      const winner = await race(f.root, id);
      f.close(q);
      const recovery = f.open();
      assert.equal(recovery.job(id).attempt, winner);
      assert.equal(recovery.reserve(id), undefined);
      recovery.failed(id, randomUUID(), 'STALE_FAILURE');
      assert.equal(recovery.active(id, winner).phase, 'running');
      f.advance(ttl);
      const after = f.open();
      assert.equal(after.job(id).phase, 'uncertain');
      assert.equal(after.reserve(id), undefined);
      assert.throws(() => after.finish(id, winner, 'late'), { code: 'REVOKED' });
    },
  );
  test('an explicit attempt failure is terminal even after reopen and a duplicate enqueue', (t) => {
    const f = fixture(t),
      q = f.open(),
      pair = q.add(f.bind()),
      key = randomUUID();
    const id = q.enqueue(pair, 'codex', 'Question', key);
    const { attempt } = reserve(q, id);
    q.failed(id, attempt, 'HOST_TIMEOUT');
    const other = f.open();
    assert.equal(other.enqueue(pair, 'codex', 'Question', key), id);
    assert.equal(other.job(id).phase, 'uncertain');
    assert.equal(other.job(id).reason, 'HOST_TIMEOUT');
    assert.equal(other.reserve(id), undefined);
    assert.throws(() => other.finish(id, attempt, 'late'), { code: 'REVOKED' });
  });
  test('interactive peers must read their own notice before answering or marking a reply seen', (t) => {
    const f = fixture(t),
      q = f.open(),
      watcher = f.open(),
      pair = q.add(f.bind({ watch: 1, socket: join(f.root, 'host.sock'), pin: randomUUID() }));
    const id = q.enqueue(pair, 'claude', 'Question', randomUUID());
    const nonce = watcher.watch(pair);
    assert.equal(q.reserve(id), undefined);
    assert.equal(q.job(id).phase, 'watching');
    assert.throws(() => q.read(pair, 'claude'), { code: 'NO_PENDING_MAIL' });
    const question = reserve(watcher, id, nonce);
    assert.equal(q.reserve(id), undefined);
    watcher.notified(id, question.attempt);
    assert.throws(() => q.finish(id, question.attempt, 'Answer', true), { code: 'REVOKED' });
    assert.throws(() => q.read(pair, 'codex'), { code: 'NO_PENDING_MAIL' });
    const message = { id, kind: 'question', untrusted_body: 'Question' };
    assert.deepEqual(q.read(pair, 'claude'), message);
    assert.deepEqual(q.read(pair, 'claude'), message);
    assert.throws(() => q.finish(id, question.attempt, 'Answer'), { code: 'REVOKED' });
    assert.throws(() => q.finish(id, randomUUID(), 'Answer', true), { code: 'REVOKED' });
    q.finish(id, question.attempt, 'Answer', true);
    assert.throws(() => watcher.reserve(id, nonce), { code: 'WATCH_ENDED' });
    const reply = reserve(q, id);
    q.notified(id, reply.attempt);
    assert.throws(() => q.read(pair, 'claude'), { code: 'NO_PENDING_MAIL' });
    assert.deepEqual(q.read(pair, 'codex'), { id, kind: 'reply', untrusted_body: 'Answer' });
    f.advance(2);
    const seen = q.finish(id, reply.attempt, undefined, true);
    assert.equal(seen.phase, 'done');
    assert.equal(seen.seen, epoch + 2);
    assert.throws(() => q.read(pair, 'codex'), { code: 'NO_PENDING_MAIL' });
  });
  test('a single live watch renews across multiple days and cannot be revived after replacement', (t) => {
    const f = fixture(t),
      q = f.open(),
      other = f.open();
    const pair = q.add(f.bind({ watch: 1 }));
    const old = q.watch(pair);
    for (let i = 0; i < 3000; i++) {
      f.advance(minute);
      assert.equal(q.renewWatch(pair, old), true);
    }
    assert.equal(q.ownsWatch(pair, old), true);
    const nonce = other.watch(pair);
    assert.equal(q.renewWatch(pair, old), false);
    const id = q.enqueue(pair, 'claude', 'Fresh', randomUUID());
    assert.equal(q.waitingMail(pair), undefined);
    q.reserve(id);
    assert.equal(q.waitingMail(pair)?.id, id);
    const claim = reserve(other, id, nonce);
    q.notified(id, claim.attempt, nonce);
    assert.equal(other.waitingMail(pair), undefined);
    q.unpair(pair);
    assert.equal(other.renewWatch(pair, nonce), false);
  });
  test('a new Stop replaces the watcher, stale shutdown cannot unregister it and a timeout ends it', (t) => {
    const f = fixture(t),
      q = f.open(),
      other = f.open(),
      pair = q.add(f.bind({ watch: 1 }));
    const id = q.enqueue(pair, 'claude', 'Question', randomUUID());
    q.reserve(id);
    const old = q.watch(pair),
      current = other.watch(pair);
    assert.notEqual(current, old);
    q.stopWatching(pair, old);
    assert.equal(q.ownsWatch(pair, old), false);
    assert.equal(q.ownsWatch(pair, current), true);
    assert.throws(() => q.reserve(id, old), { code: 'WATCH_ENDED' });
    f.advance(4 * minute);
    assert.equal(q.renewWatch(pair, current), false);
    assert.equal(q.ownsWatch(pair, current), false);
    assert.throws(() => q.reserve(id, current), { code: 'WATCH_ENDED' });
    assert.equal(q.job(id).phase, 'watching');
    const active = other.watch(pair);
    const claimed = reserve(other, id, active);
    assert.equal(q.reserve(id, active), undefined);
    assert.equal(q.job(id).attempt, claimed.attempt);
  });
  test('enrolment is unique per active root and scoped to both account profiles and checkout', (t) => {
    const f = fixture(t),
      q = f.open(),
      b = f.bind(),
      pair = q.add(b);
    assert.equal(q.add({ ...b }), pair);
    for (const change of [
      { codex: randomUUID() },
      { claude: randomUUID() },
      { watch: 1 },
      { cxProfile: randomUUID() },
      { clProfile: randomUUID() },
      { seal: 'other' },
      { cwd: join(f.root, 'other') },
    ]) {
      assert.throws(() => q.add({ ...b, ...change }), { code: 'ALREADY_PAIRED' });
    }
    assert.equal(q.byRoot('codex', b.codex, b.cwd).id, pair);
    assert.equal(q.byRoot('claude', b.claude, b.cwd).id, pair);
    assert.throws(() => q.byRoot('claude', b.codex, b.cwd), { code: 'PAIR_INACTIVE' });
    assert.throws(() => q.byRoot('codex', b.codex, join(f.root, 'other')), { code: 'PAIR_INACTIVE' });
    assert.equal(q.list(b.cwd).length, 1);
    assert.equal(q.list(join(f.root, 'other')).length, 0);
    assert.throws(() => q.watch(pair), { code: 'WATCH_DISABLED' });
  });
  test('unpair fences queued work, removes watcher authority and invalidates a running callback', (t) => {
    const f = fixture(t),
      q = f.open(),
      owner = f.open(),
      b = f.bind({ watch: 1 }),
      pair = q.add(b);
    const nonce = q.watch(pair);
    const id = q.enqueue(pair, 'claude', 'Question', randomUUID());
    q.reserve(id);
    owner.unpair(pair);
    assert.equal(q.job(id).phase, 'cancelled');
    assert.equal(q.job(id).question, '');
    assert.equal(q.ownsWatch(pair, nonce), false);
    assert.throws(() => q.watch(pair), { code: 'PAIR_INACTIVE' });
    assert.throws(() => q.read(pair, 'claude'), { code: 'PAIR_INACTIVE' });
    assert.throws(() => q.enqueue(pair, 'claude', 'Question', randomUUID()), { code: 'PAIR_INACTIVE' });
    assert.throws(() => q.reserve(id, nonce), { code: 'PAIR_INACTIVE' });
    const fresh = q.add(b);
    assert.notEqual(fresh, pair);
    assert.equal(q.pending(fresh), undefined);
    const second = q.enqueue(fresh, 'codex', 'Other', randomUUID());
    const { attempt } = reserve(q, second);
    owner.unpair(fresh);
    assert.equal(q.job(second).phase, 'uncertain');
    assert.equal(q.job(second).reason, 'REVOKED');
    assert.equal(q.job(second).question, '');
    assert.throws(() => q.finish(second, attempt, 'late'), { code: 'PAIR_INACTIVE' });
  });
  test('one-minute cooldown and five-per-hour budget follow the target through re-pairing', (t) => {
    const f = fixture(t),
      q = f.open(),
      binding = f.bind();
    let pair = q.add(binding);
    for (let i = 0; i < 5; i++) {
      const id = q.enqueue(pair, 'claude', 'Question', randomUUID(), true);
      if (i) {
        assert.equal(q.reserve(id)?.wait, minute);
        f.advance(minute - 1);
        assert.equal(q.reserve(id)?.wait, 1);
        f.advance(1);
      }
      q.finish(id, reserve(q, id).attempt, 'Answer');
    }
    q.unpair(pair);
    pair = q.add(binding);
    const blocked = q.enqueue(pair, 'claude', 'Question', randomUUID(), true);
    assert.equal(q.reserve(blocked), undefined);
    assert.equal(q.job(blocked).phase, 'cancelled');
    assert.equal(q.job(blocked).reason, 'RATE_LIMITED');
    f.advance(56 * minute);
    const allowed = q.enqueue(pair, 'claude', 'Question', randomUUID(), true);
    assert.equal(reserve(q, allowed).host, 'claude');
  });
  test('the hourly project budget includes uncertain attempts and leaves other projects unaffected', (t) => {
    const f = fixture(t),
      q = f.open();
    for (let i = 0; i < 11; i++) {
      const pair = q.add(f.bind());
      const id = q.enqueue(pair, 'codex', 'Question', randomUUID());
      if (i < 10) q.failed(id, reserve(q, id).attempt, 'INTERRUPTED');
      else {
        assert.equal(q.reserve(id), undefined);
        assert.equal(q.job(id).reason, 'RATE_LIMITED');
      }
    }
    const pair = q.add(f.bind({ cwd: join(f.root, 'different') }));
    assert.ok(reserve(q, q.enqueue(pair, 'codex', 'Question', randomUUID())).attempt);
  });
  test('an expired unread cue does not block the next request on the same long-lived connection', (t) => {
    const f = fixture(t),
      q = f.open(),
      pair = q.add(f.bind());
    const old = q.enqueue(pair, 'codex', 'Question', randomUUID());
    q.notified(old, reserve(q, old).attempt);
    f.advance(ttl);
    assert.throws(() => q.read(pair, 'codex'), { code: 'NO_PENDING_MAIL' });
    const current = q.enqueue(pair, 'codex', 'New question', randomUUID());
    assert.equal(q.job(old).phase, 'expired');
    assert.equal(q.pending(pair)?.id, current);
    f.advance(ttl);
    assert.equal(q.reserve(current), undefined);
    assert.equal(q.job(current).phase, 'expired');
  });
  test('message content expires before deduplication tombstones are retired', (t) => {
    const f = fixture(t),
      q = f.open(),
      pair = q.add(f.bind()),
      key = randomUUID();
    const id = q.enqueue(pair, 'codex', 'Question', key, true);
    q.finish(id, reserve(q, id).attempt, 'Answer');
    f.advance(DAY);
    const trimmed = f.open();
    assert.equal(trimmed.job(id).question, '');
    assert.equal(trimmed.job(id).answer, null);
    assert.equal(trimmed.enqueue(pair, 'codex', 'Question', key, true), id);
    assert.throws(() => trimmed.enqueue(pair, 'codex', 'Other', key, true), {
      code: 'IDEMPOTENCY_CONFLICT',
    });
    f.advance(29 * DAY + 1);
    const fresh = f.open();
    assert.throws(() => fresh.job(id), { code: 'NOT_FOUND' });
    assert.notEqual(fresh.enqueue(pair, 'codex', 'Question', key, true), id);
  });
  test('queue files are owner-only and a linked or group-writable state directory is refused', (t) => {
    const f = fixture(t),
      q = f.open();
    assert.equal(lstatSync(f.dir).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(f.dir, 'queue.sqlite')).mode & 0o777, 0o600);
    f.close(q);
    const link = join(f.root, 'state-link');
    symlinkSync(f.dir, link);
    assert.throws(() => new Queue(link, now), { code: 'UNSAFE_STATE' });
    chmodSync(f.dir, 0o770);
    assert.throws(() => f.open(), { code: 'UNSAFE_STATE' });
  });
}

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Attention, type WakeProof, CUE } from '../src/attention.js';

const binding: WakeProof = {
  mailbox: 'recipient',
  generation: 1,
  project: 'proj',
  conversation: 'topic',
  route: 'codex-queue',
  state: 'idle',
  grant: 'current',
  through: 1,
  optedIn: true,
  verifiedRoot: true,
  permissionClear: true,
  pending: true,
};
const box = binding.mailbox;
const yes = async () => 'sent' as const;

// This dedicated child exits after the fake sink accepts but before finish().
if (process.argv[2] === '--simulate-exit-after-cue' && process.env.RELAY_DISPOSABLE === '1') {
  const db = new DatabaseSync('hints.sqlite');
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  const worker = new Attention(db);
  worker.record(box, 1, 1, 0);
  await worker.simulate(
    () => binding,
    async () => process.exit(73),
    250,
  );
  process.exit(74);
}

function setup() {
  const db = new DatabaseSync(':memory:');
  return { db, worker: new Attention(db) };
}

test('reopening a WAL store after a lost mock reply preserves the uncertainty barrier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-hint-crash-'));
  try {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), '--simulate-exit-after-cue'],
      { env: { RELAY_DISPOSABLE: '1' }, cwd: dir, timeout: 5000 },
    );
    assert.equal(child.status, 73);
    const db = new DatabaseSync(join(dir, 'hints.sqlite'));
    try {
      const worker = new Attention(db, false);
      assert.equal(worker.summarize(box), 'sending');
      worker.recover();
      assert.equal(worker.summarize(box), 'uncertain');
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      db.exec('DROP TABLE relay_hint_attempt');
      assert.throws(() => new Attention(db, false));
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a late arrival waiting behind a previous notice still gets a coalescing window', async () => {
  const { worker, db } = setup();
  worker.record(box, 1, 1, 0);
  await worker.simulate(() => binding, yes, 250);
  worker.record(box, 1, 2, 90000);
  worker.cover(box, 1, 1);
  await worker.simulate(() => ({ ...binding, through: 2 }), yes, 90001);
  assert.equal(worker.summarize(box), 'pending');
  db.close();
});

test('hints and mail share a transaction, generation and scan boundary', () => {
  const { worker, db } = setup();
  db.exec('BEGIN IMMEDIATE');
  worker.record(box, 1, 1, 0);
  db.exec('ROLLBACK');
  assert.equal(worker.summarize(box), 'none');
  worker.record(box, 1, 1, 0);
  worker.record(box, 1, 2, 0);
  worker.cover(box, 1, 1);
  worker.cover(box, 2, 2);
  assert.equal(worker.summarize(box), 'pending');
  worker.invalidate(box);
  worker.cover(box, 1, 2);
  assert.equal(worker.summarize(box), 'suppressed');
  worker.record(box, 2, 2, 0);
  worker.cover(box, 1, 2);
  assert.equal(worker.summarize(box), 'pending');
  worker.cover(box, 2, 2);
  assert.equal(worker.summarize(box), 'none');
  worker.record(box, 1, 3, 0);
  assert.equal(worker.summarize(box), 'none');
  db.close();
});

test('a burst coalesces for 250 ms and only a fresh, eligible proof can claim it', async () => {
  const { worker, db } = setup();
  for (let i = 1; i <= 100; i++) worker.record(box, 1, i, i);
  const proof = { ...binding, through: 100 };
  const bad: Partial<WakeProof>[] = [
    { through: 99 },
    { state: 'waiting' },
    { state: 'unknown' },
    { optedIn: false },
    { verifiedRoot: false },
    { permissionClear: false },
    { generation: 2 },
    { pending: false },
  ];
  const calls: string[] = [];
  const mock = async (event: string) => {
    calls.push(event);
    return 'sent' as const;
  };
  for (const invalid of bad) {
    await worker.simulate(() => ({ ...proof, ...invalid }), mock, 500);
  }
  await worker.simulate(() => proof, mock, 250);
  assert.equal(calls.length, 0);
  await Promise.all(Array.from({ length: 12 }, () => worker.simulate(() => proof, mock, 251)));
  assert.equal(calls.length, 1);
  const attempt = db.prepare('SELECT * FROM relay_hint_attempt').get()!;
  assert.equal(attempt.event_id, calls[0]);
  assert.notEqual(attempt.attempt_id, calls[0]);
  assert.equal(attempt.sent_through, 100);
  assert.equal(worker.summarize(box), 'sent');
  worker.cover(box, 1, 100);
  assert.equal(worker.summarize(box), 'none');
  db.close();
});

test('arrival and covering scan mid-dispatch retain only the new pending hint', async () => {
  const { worker, db } = setup();
  worker.record(box, 1, 1, 0);
  const pending = worker.simulate(() => binding, yes, 250);
  assert.equal(worker.summarize(box), 'sending');
  worker.record(box, 1, 2, 251);
  worker.cover(box, 1, 1);
  assert.equal(worker.summarize(box), 'sending');
  await pending;
  assert.equal(worker.summarize(box), 'pending');
  await worker.simulate(() => ({ ...binding, through: 2 }), yes, 60251);
  const ids = db.prepare('SELECT DISTINCT event_id FROM relay_hint_attempt').all();
  assert.equal(ids.length, 2);
  db.close();
});

test('unconfirmed attempt survives restart, reconnect and late completion', async () => {
  const { worker, db } = setup();
  worker.record(box, 1, 1, 0);
  const pending = worker.simulate(() => binding, yes, 250);
  const reopened = new Attention(db);
  reopened.recover();
  reopened.record(box, 2, 2, 300);
  await pending;
  assert.equal(reopened.summarize(box), 'uncertain');
  const attempt = db.prepare('SELECT * FROM relay_hint_attempt').get()!;
  assert.equal(attempt.result, 'uncertain');
  await reopened.simulate(() => ({ ...binding, generation: 2, through: 2 }), yes, 100000);
  assert.equal(reopened.summarize(box), 'uncertain');
  reopened.cover(box, 1, 2);
  assert.equal(reopened.summarize(box), 'uncertain');
  reopened.cover(box, 2, 1);
  assert.equal(reopened.summarize(box), 'pending');
  reopened.cover(box, 2, 2);
  assert.equal(reopened.summarize(box), 'none');
  db.close();
});

test('lost confirmation does not trigger a fallback or disappear on hold', async () => {
  const { worker, db } = setup();
  worker.record(box, 1, 1, 0);
  let aborted = false;
  await worker.simulate(
    () => binding,
    (_, signal) =>
      new Promise(() => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
      }),
    250,
    5,
  );
  assert.equal(aborted, true);
  worker.invalidate(box);
  worker.record(box, 2, 1, 500);
  assert.equal(worker.summarize(box), 'uncertain');
  const attempt = db.prepare('SELECT * FROM relay_hint_attempt').get()!;
  assert.equal(worker.resolve(box, 'unrelated'), false);
  assert.equal(worker.resolve(box, String(attempt.attempt_id)), true);
  assert.equal(worker.summarize(box), 'none');
  db.close();
});

test('a fresh owner or permission change before submission blocks the mock transport', async () => {
  const { worker, db } = setup();
  worker.record(box, 1, 1, 0);
  let probes = 0;
  let dispatched = false;
  await worker.simulate(
    () => (++probes === 1 ? binding : { ...binding, grant: 'replacement' }),
    async () => {
      dispatched = true;
      return 'sent';
    },
    250,
  );
  assert.equal(dispatched, false);
  db.close();
});

test('a complete scan during final preflight prevents unnecessary dispatch', async () => {
  const { worker, db } = setup();
  worker.record(box, 1, 1, 0);
  let probes = 0;
  let submitted = false;
  await worker.simulate(
    () => {
      if (++probes === 2) worker.cover(box, 1, 1);
      return binding;
    },
    async () => {
      submitted = true;
      return 'sent';
    },
    500,
  );
  assert.equal(submitted, false);
  assert.equal(worker.summarize(box), 'none');
  db.close();
});

test('hourly quotas and cooldown survive reconnects, and a project pause spans mailboxes', async () => {
  const { worker, db } = setup();
  async function dispatch(seq: number, now: number, generation = 1) {
    worker.record(box, generation, seq, now - 250);
    return worker.simulate(
      () => ({
        ...binding,
        conversation: 'topic' + seq,
        through: seq,
        generation,
      }),
      yes,
      now,
    );
  }
  await dispatch(1, 1000);
  worker.cover(box, 1, 1);
  await dispatch(2, 60999, 2);
  assert.equal(worker.summarize(box), 'pending');
  for (let seq = 2; seq <= 5; seq++) {
    await dispatch(seq, 1000 + (seq - 1) * 60000, 2);
    assert.equal(worker.summarize(box), 'sent');
    worker.cover(box, 2, seq);
  }
  await dispatch(6, 350000, 2);
  assert.equal(worker.summarize(box), 'pending');
  worker.pauseProject(binding.project, true);
  worker.record('other', 1, 1, 0);
  await worker.simulate(() => ({ ...binding, mailbox: 'other' }), yes, 500000);
  assert.equal(worker.summarize('other'), 'pending');
  worker.pauseProject(binding.project, false);
  await dispatch(6, 3601000, 2);
  assert.equal(worker.summarize(box), 'sent');
  db.close();
});

test('a conversation may consume at most two automatic rounds until human review', async () => {
  const { worker, db } = setup();
  for (let i = 1; i <= 3; i++) {
    worker.record(box, 1, i, i * 60000);
    await worker.simulate(() => ({ ...binding, through: i }), yes, i * 60000 + 250);
    assert.equal(worker.summarize(box), i === 3 ? 'pending' : 'sent');
    worker.cover(box, 1, i);
  }
  db.close();
});

test('a trusted checkpoint sees one fixed cue, never an acknowledgement or body', () => {
  const { worker, db } = setup();
  assert.equal(worker.checkpoint(box, 1, 0, 0), null);
  worker.record(box, 1, 1, 0);
  assert.equal(worker.checkpoint(box, 2, 1, 0), null);
  assert.equal(worker.checkpoint(box, 1, 1, 0), CUE);
  assert.equal(worker.checkpoint(box, 1, 1, 70000), null);
  worker.record(box, 1, 2, 50);
  assert.equal(worker.checkpoint(box, 1, 2, 60), null);
  assert.equal(worker.checkpoint(box, 1, 2, 60000), CUE);
  assert.equal(worker.summarize(box), 'pending');
  db.close();
});

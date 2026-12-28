import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lab, key } from './lab.js';

test('human preview and interrupted scans neither fetch nor cover later arrivals', (t) => {
  const { relay, a, b, send } = lab(t);
  const m = send(a, b);
  send(a, b);
  const preview = relay.inspect('show', m.message_id);
  assert.ok('untrusted_body' in preview && preview.untrusted_body === 'Question?');
  assert.equal(a.call('status', { message_id: m.message_id }).fetched_at, null);
  const first = b.inbox({ limit: 1 });
  assert.ok(first.next_cursor);
  assert.equal(relay.attention.summarize(b.id), 'pending');
  assert.throws(() => b.inbox({ cursor: first.next_cursor, folder: 'deferred' }), /CURSOR_STALE/);
  assert.throws(() => a.inbox({ cursor: first.next_cursor }), /CURSOR_STALE/);
  const last = send(a, b);
  const second = b.inbox({ cursor: first.next_cursor });
  assert.equal(second.has_more, false);
  assert.equal(second.items.length, 1);
  assert.equal(second.snapshot, first.snapshot);
  assert.equal(relay.attention.summarize(b.id), 'pending');
  assert.equal(b.inbox().items.at(-1)!.message_id, last.message_id);
  assert.equal(relay.attention.summarize(b.id), 'none');
});

test('wait handles early replies, filters unrelated activity and excludes bare fetch events', async (t) => {
  const { relay, a, b, c, send } = lab(t);
  const m = send(a, b);
  const id = { message_id: m.message_id };
  const args = { ...id, after: m.event_cursor, timeout_ms: 20 };
  const wait = () => relay.wait(a.proof('wait'), args, new AbortController().signal);
  const first = wait();
  send(c, a);
  b.call('read', id);
  assert.equal((await first).timeout, true);
  b.call('reply', { ...id, key: key(), body: 'Here' });
  assert.equal((await wait()).timeout, false);
  const status = a.call('status', id);
  const waiting = relay.wait(
    a.proof('wait'),
    { ...args, after: status.event_cursor },
    new AbortController().signal,
  );
  b.call('ack', { ...id, decision: 'accepted' });
  assert.equal((await waiting).timeout, false);
});

test('revocation, cancellation and task changes tear down waiters', async (t) => {
  const { relay, a, b, send } = lab(t);
  const abort = new AbortController();
  const w = () => relay.wait(a.proof('wait'), {}, abort.signal);
  const first = w();
  await assert.rejects(w(), /LIMITED/);
  abort.abort();
  await assert.rejects(first, /CANCELLED/);
  const waiting = relay.wait(a.proof('wait'), {}, new AbortController().signal);
  a.presence('different');
  await assert.rejects(waiting, /IDENTITY_UNVERIFIED/);
  const id = send(a, b);
  const receipt = relay.wait(
    a.proof('wait'),
    { message_id: id.message_id },
    new AbortController().signal,
  );
  relay.control(b.id, 'revoke');
  await assert.rejects(receipt, /NOT_FOUND/);
  assert.equal(relay.doctor().waiting, 0);
});

test('invalid wait consumes the permit, and other tools cannot use it', async (t) => {
  const { relay, a } = lab(t);
  const p = a.proof('wait');
  await assert.rejects(
    relay.wait(p, { timeout_ms: -1 }, new AbortController().signal),
    /INVALID_ARGUMENT/,
  );
  await assert.rejects(relay.wait(p, {}, new AbortController().signal), /IDENTITY_UNVERIFIED/);
  const q = a.proof('wait');
  assert.throws(() => relay.call(q, 'relay_inbox', {}), /IDENTITY_UNVERIFIED/);
});

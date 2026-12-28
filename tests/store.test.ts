import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lab, key } from './lab.js';

test('fetch, explicit acceptance and reply are independent and isolated', (t) => {
  const { a, b, c, d, send, db } = lab(t);
  const m = send(a, b);
  const id = { message_id: m.message_id };
  assert.equal(b.inbox().pending_count, 1);
  for (const other of [a, c, d]) {
    assert.equal(other.inbox().pending_count, 0);
    assert.throws(() => other.call('read', id), /NOT_FOUND/);
  }
  assert.throws(() => b.call('ack', { ...id, decision: 'accepted' }), /INVALID_STATE/);
  assert.equal(b.call('read', id).untrusted_body, 'Question?');
  assert.equal(b.inbox().pending_count, 1);
  b.call('ack', { ...id, decision: 'deferred' });
  assert.equal(b.inbox().pending_count, 0);
  assert.equal(b.inbox({ folder: 'deferred' }).items.length, 1);
  const receipt = b.call('ack', { ...id, decision: 'accepted' });
  assert.equal(b.call('ack', { ...id, decision: 'accepted' }).decided_at, receipt.decided_at);
  const reply = b.call('reply', { ...id, key: key(), body: 'Answer' });
  assert.equal(reply.conversation_id, m.message_id);
  assert.equal(a.call('read', { message_id: reply.message_id }).untrusted_body, 'Answer');
  assert.deepEqual(a.call('status', id).reply_ids, [reply.message_id]);
  assert.equal(b.call('ack', { ...id, outcome: 'done' }).outcome, 'done');
  assert.throws(() => b.call('ack', { ...id, outcome: 'failed' }), /INVALID_STATE/);
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE event='stored'").get()!.n, 2);
});
test('same key and task survive generation replacement, stale handles cannot create work', (t) => {
  const { a, b, db } = lab(t);
  const input = { target: a.target(b), kind: 'change', body: 'Please review', key: key() };
  const m = a.call('send', input);
  b.rebind();
  assert.equal(a.call('send', input).message_id, m.message_id);
  assert.throws(() => a.call('send', { ...input, key: key() }), /STALE_TARGET/);
  assert.throws(() => a.call('send', { ...input, body: 'Changed' }), /IDEMPOTENCY_CONFLICT/);
  a.rebind();
  assert.equal(a.call('send', { ...input, target: a.target(b) }).message_id, m.message_id);
  assert.equal(db.prepare('SELECT count(*) n FROM mail').get()!.n, 1);
});
for (const participant of ['sender', 'recipient'])
  test('reassignment quarantines old replies and metadata for ' + participant, (t) => {
    const { a, b, send } = lab(t);
    const m = send(a, b);
    b.call('read', { message_id: m.message_id });
    const changed = participant === 'sender' ? a : b;
    changed.presence('new task');
    changed.presence('Auth');
    assert.throws(
      () => b.call('reply', { message_id: m.message_id, body: 'Stale', key: key() }),
      /NOT_FOUND|STALE_PARENT/,
    );
    assert.equal(b.inbox().pending_count, 0);
    assert.throws(() => a.call('status', { message_id: m.message_id }), /NOT_FOUND/);
  });
test('delivery expires but accepted work can still finish and reply', (t) => {
  const { a, b, send, tick, db, relay } = lab(t);
  const id = { message_id: send(a, b, { ttl_s: 60 }).message_id };
  b.call('read', id);
  b.call('ack', { ...id, decision: 'accepted' });
  tick(60000);
  relay.cleanup();
  a.rebind();
  b.rebind();
  assert.equal(db.prepare('SELECT body FROM mail').get()!.body, null);
  assert.throws(() => b.call('read', id), /EXPIRED/);
  b.call('reply', { ...id, key: key(), body: 'tests passed' });
  b.call('ack', { ...id, outcome: 'done' });
  assert.throws(() => b.call('reply', { ...id, key: key(), body: 'late' }), /EXPIRED/);
});

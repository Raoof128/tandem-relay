import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { lab } from './lab.js';
import { openStore } from '../src/store.js';

test('replacement must confirm current work before it can see pending mail', (t) => {
  const { a, b, relay, send } = lab(t);
  const message_id = send(a, b).message_id;
  const { code, nonce } = relay.join(b.identity);
  relay.approve(code);
  b.bound = relay.collect(nonce);
  assert.throws(() => b.call('read', { message_id }), /IDENTITY_UNVERIFIED/);
  assert.equal(a.call('find', { mailbox_id: b.id }).matches.length, 0);
  b.presence();
  assert.equal(b.inbox().pending_count, 1);
});
test('old pending join cannot take over after another replacement', (t) => {
  const { b, relay } = lab(t);
  const { code } = relay.join(b.identity);
  b.rebind();
  assert.throws(() => relay.approve(code), /IDENTITY_UNVERIFIED/);
});
for (const ddl of ['DROP TRIGGER valid_reply', 'DROP VIEW eligible', 'DROP TABLE relay_hint_attempt']) {
  test('missing schema component refuses open even with good SQLite integrity: ' + ddl, (t) => {
    const { db, path } = lab(t);
    db.exec(ddl);
    db.close();
    assert.throws(() => openStore(path), /STORE_UNAVAILABLE/);
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(raw.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    } finally {
      raw.close();
    }
  });
}

test('an empty pending scan during a sender hold cannot dismiss unread reminders', (t) => {
  const { a, b, relay, send } = lab(t);
  send(a, b);
  relay.control(a.id, 'hold');
  assert.equal(b.inbox().items.length, 0);
  relay.control(a.id, 'release');
  assert.equal(relay.attention.summarize(b.id), 'pending');
  assert.equal(b.inbox().items.length, 1);
  assert.equal(relay.attention.summarize(b.id), 'none');
});
test('claim-only selection becomes stale when file lease expires during handle lifetime', (t) => {
  const { a, b, tick } = lab(t);
  b.call('claim', { op: 'acquire', paths: ['test.ts'] });
  for (let i = 0; i < 15; i++) {
    tick(39000);
    a.inbox();
    b.inbox();
  }
  const target = a.call('find', { path: 'test.ts' }).matches[0].target;
  assert.ok(target);
  tick(15000);
  assert.throws(
    () => a.call('send', { target, key: 'not-a-valid-send-now', body: 'Q', kind: 'question' }),
    /STALE_TARGET/,
  );
});
test('other profile pairs cannot discover this project or invalidate its selections', (t) => {
  const { a, b, c, root, relay } = lab(t);
  c.presence('Elsewhere');
  const target = a.call('find', { task: 'Auth' }).matches[0].target;
  assert.ok(target);
  const { tree } = relay.trust(root, true, 'sandbox', 'sandbox');
  const join = relay.join({ ...b.identity, tree, profile: 'sandbox' });
  relay.approve(join.code);
  const bound = relay.collect(join.nonce);
  relay.call(relay.issue(bound, 'relay_presence'), 'relay_presence', { task: 'Auth', area: 'backend' });
  assert.deepEqual(relay.call(relay.issue(bound, 'relay_find'), 'relay_find', {}).matches, []);
  assert.ok(
    a.call('send', { target, key: 'independent-key-01', kind: 'update', body: 'Independent' })
      .message_id,
  );
});

test('redact the fingerprint after seven days and keep delivery expiry visible', (t) => {
  const { a, b, db, tick, relay, send } = lab(t);
  const message_id = send(a, b).message_id;
  tick(7 * 86400000);
  relay.cleanup();
  a.rebind();
  assert.equal(db.prepare('SELECT digest FROM mail').get()!.digest, null);
  assert.throws(() => db.exec("UPDATE mail SET digest='restore'"), /redaction only/);
  assert.equal(a.call('status', { message_id }).delivery_expired, true);
});

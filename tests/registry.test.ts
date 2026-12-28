import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lab } from './lab.js';

test('active generation and one-time proof required even for reads', (t) => {
  const { a, relay, tick } = lab(t);
  const stale = a.bound;
  const proof = a.proof('inbox');
  relay.call(proof, 'relay_inbox', {});
  assert.throws(() => relay.call(proof, 'relay_inbox', {}), /IDENTITY_UNVERIFIED/);
  a.rebind();
  assert.throws(() => relay.issue(stale, 'relay_inbox'), /IDENTITY_UNVERIFIED/);
  const old = a.proof('inbox');
  tick(30000);
  assert.throws(() => relay.call(old, 'relay_inbox', {}), /IDENTITY_UNVERIFIED/);
  tick(15000);
  assert.throws(() => a.inbox(), /IDENTITY_UNVERIFIED/);
});
test('revoke, hold and pause block access and do not release quarantined mail', (t) => {
  const { a, b, send, relay } = lab(t);
  const id = { message_id: send(a, b).message_id };
  relay.control(b.id, 'hold');
  assert.throws(() => b.call('read', id), /IDENTITY_UNVERIFIED/);
  assert.throws(() => a.call('status', id), /NOT_FOUND/);
  relay.control(b.id, 'release');
  b.rebind();
  relay.pause(true);
  assert.throws(() => b.inbox(), /IDENTITY_UNVERIFIED/);
  relay.pause(false);
  b.rebind();
  relay.control(b.id, 'revoke');
  assert.throws(() => b.rebind(), /REVOKED/);
});

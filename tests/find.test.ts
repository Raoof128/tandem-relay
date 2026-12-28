import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lab, key } from './lab.js';

test('duplicate names, pagination, hidden offline peer, exact selection and offline consent', (t) => {
  const { a, b, c, relay } = lab(t);
  const res = a.call('find', { limit: 1 });
  assert.ok(res.ambiguous);
  assert.equal(res.matches[0].target, undefined);
  assert.ok(res.next_cursor);
  assert.equal(a.call('find', { cursor: res.next_cursor }).matches.length, 1);
  relay.control(c.id, 'offline');
  const visible = a.call('find', { task: 'AUTH' });
  assert.ok(visible.ambiguous);
  assert.equal(visible.matches.length, 1);
  assert.ok(a.target(b));
  const args = { target: a.target(c, true), body: 'offline', key: key(), kind: 'change' };
  assert.throws(() => a.call('send', args), /UNAVAILABLE/);
  a.call('send', { ...args, allow_offline: true });
  c.rebind();
  assert.equal(c.inbox().pending_count, 1);
});
test('new plausible candidate invalidates implicit handle', (t) => {
  const { a, c } = lab(t);
  c.presence('different');
  const target = a.call('find', { task: 'auth' }).matches[0].target;
  assert.ok(target);
  c.presence('Auth');
  assert.throws(
    () => a.call('send', { target, kind: 'conflict', body: 'Choose one', key: key() }),
    /STALE_TARGET/,
  );
});

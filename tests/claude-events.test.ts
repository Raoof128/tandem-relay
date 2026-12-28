import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { EVENT_TYPE, PushOnlyEvents, type StreamProof } from '../src/events.js';

const ref = { mailbox: 'a', requestId: 7, connection: 'connA' };
const peer = { mailbox: 'b', requestId: 7, connection: 'connB' };
const healthy: StreamProof = {
  ...ref,
  generation: 1,
  root: 'session',
  approval: 'unique-grant',
  granted: true,
  exclusive: true,
  eligibleHost: true,
  verified: true,
  permissionClear: true,
  protocol: '2026-07-28',
  unattendedResponses: 0,
};
const other = { ...healthy, root: 'other', mailbox: peer.mailbox, connection: peer.connection };
const request = { name: 'relay.inbox_pending', arguments: {}, heartbeatMs: 10000 };
const meta = { 'io.modelcontextprotocol/subscriptionId': ref.requestId };
const id = randomUUID();

test('stream is push-only, empty-argument, and emits active before notices, without replay', () => {
  const streams = new PushOnlyEvents(() => healthy);
  assert.deepEqual(EVENT_TYPE.delivery, ['push']);
  assert.equal(EVENT_TYPE.inputSchema.additionalProperties, false);
  assert.equal(EVENT_TYPE.payloadSchema.additionalProperties, false);
  assert.equal(streams.emit(ref, id, 0), null);
  const active = streams.subscribe(ref, { ...request, cursor: 'never-replay' }, 0);
  assert.deepEqual(active, {
    jsonrpc: '2.0',
    method: 'notifications/events/active',
    params: { cursor: null, truncated: false, heartbeatMs: 10000, _meta: meta },
  });
  const occurrence = streams.emit(ref, id, 1);
  assert.deepEqual(occurrence, {
    jsonrpc: '2.0',
    method: 'notifications/events/event',
    params: {
      name: request.name,
      data: { pending: true },
      cursor: null,
      timestamp: new Date(1).toISOString(),
      eventId: id,
      _meta: meta,
    },
  });
  assert.equal(streams.emit(ref, id, 2), null);
  assert.equal(streams.emit(ref, '/command', 3), null);
  assert.equal(streams.tick(ref, 10000), null);
  assert.deepEqual(streams.tick(ref, 10001), {
    jsonrpc: '2.0',
    method: 'notifications/events/heartbeat',
    params: { cursor: null, _meta: meta },
  });
  assert.equal(streams.tick(ref, 40001)?.method, 'notifications/events/terminated');
  assert.equal(streams.emit(ref, randomUUID(), 40002), null);
});

test('unknown clients, disabled beta, unbound connections and mixed principals are rejected', () => {
  for (const change of [
    { eligibleHost: false },
    { granted: false },
    { exclusive: false },
    { verified: false },
    { protocol: '2025-11-25' },
    { unattendedResponses: 20 },
    { permissionClear: false },
    { connection: 'other' },
    { mailbox: 'other' },
    { requestId: 8 },
    { approval: '' },
  ]) {
    const streams = new PushOnlyEvents(() => ({ ...healthy, ...change }));
    assert.equal(streams.subscribe(ref, request, 0), null);
  }
  const streams = new PushOnlyEvents(() => healthy);
  assert.equal(streams.subscribe(ref, { ...request, arguments: { mailbox: 'a' } }, 0), null);
  assert.equal(streams.subscribe(ref, { ...request, name: 'other' }, 0), null);
  assert.ok(streams.subscribe(ref, request, 0));
  assert.equal(streams.subscribe({ ...ref, requestId: 8 }, request, 1), null);
  assert.equal(streams.emit({ ...ref, requestId: 8 }, id, 2), null);
  assert.equal(streams.cancel({ ...ref, connection: 'other' }), false);
  assert.equal(streams.cancel(ref), true);
  assert.equal(streams.emit(ref, id, 3), null);
});

test('clear, revoked consent, lost ownership and response pause fence only their own stream', () => {
  for (const change of [
    { generation: 2 },
    { root: 'cleared' },
    { granted: false },
    { approval: 'replacement' },
    { requestId: 8 },
    { verified: false },
    { unattendedResponses: 20 },
    { permissionClear: false },
  ]) {
    let live = healthy;
    const streams = new PushOnlyEvents((mailbox) => (mailbox === ref.mailbox ? live : other));
    assert.ok(streams.subscribe(ref, request, 0));
    assert.ok(streams.subscribe(peer, request, 0));
    live = { ...healthy, ...change };
    assert.equal(streams.emit(ref, id, 1)?.method, 'notifications/events/terminated');
    live = healthy;
    assert.equal(streams.emit(ref, id, 2), null);
    assert.equal(streams.emit(peer, id, 2)?.method, 'notifications/events/event');
    assert.equal(streams.revoke(peer.mailbox)?.method, 'notifications/events/terminated');
    assert.equal(streams.emit(peer, randomUUID(), 3), null);
  }
});

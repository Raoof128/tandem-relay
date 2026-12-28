import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { admin } from '../src/service.js';
import { withBroker } from './demo.js';

type Fixture = Parameters<Parameters<typeof withBroker>[0]>[0];

async function enrollPeers({ cwd, session }: Fixture) {
  const { tree } = await admin({ op: 'trust', cwd, directory: true });
  assert.ok(typeof tree === 'string');
  const peers = {
    sender: session('codex', 'A'),
    recipient: session('claude', 'B'),
    otherRecipient: session('claude', 'C'),
    otherSender: session('codex', 'D'),
  };
  await Promise.all(Object.values(peers).map((peer) => peer.enroll(tree)));
  return peers;
}

function update(target: string) {
  return { target, kind: 'update', body: 'Tests complete', key: randomUUID() };
}

test('a hidden offline match preserves ambiguity and an exact target belongs to its requester', async () =>
  withBroker(async (fixture) => {
    const { sender, recipient, otherRecipient, otherSender } = await enrollPeers(fixture);
    await admin({ op: 'control', mailbox_id: otherRecipient.mailbox, action: 'offline' });
    const result = await sender.call('relay_find', { task: 'Auth' });
    assert.ok(result.ambiguous);
    assert.deepEqual(
      result.matches.map((m) => m.mailbox_id),
      [recipient.mailbox],
    );
    assert.equal(result.matches[0].target, undefined);

    const request = update(await sender.target(recipient));
    await otherSender.denied('relay_send', request, 'STALE_TARGET');
    // A malformed call must not leave authority behind or poison the next call.
    const forged = { ...update(await otherSender.target(recipient)), sender: sender.mailbox };
    await otherSender.denied('relay_send', forged, 'INVALID_ARGUMENT');
    assert.equal((await otherSender.call('relay_inbox')).pending_count, 0);
    assert.equal((await recipient.call('relay_inbox')).pending_count, 0);
    const { message_id } = await sender.call('relay_send', request);
    assert.equal((await recipient.call('relay_read', { message_id })).sender, sender.mailbox);
  }));

for (const role of ['sender', 'recipient'] as const) {
  test(
    'restoring the ' + role + ' task cannot restore pending mail or permit stale replies',
    async () =>
      withBroker(async (fixture) => {
        const peers = await enrollPeers(fixture);
        const { sender, recipient, otherRecipient } = peers;
        const target = await sender.target(recipient);
        const first = await sender.call('relay_send', update(target));
        const second = await sender.call('relay_send', update(target));
        const id = { message_id: first.message_id };
        await recipient.call('relay_read', id);
        const page = await recipient.call('relay_inbox', { limit: 1 });
        assert.equal(page.pending_count, 2);
        assert.ok(page.next_cursor);
        const more = { cursor: page.next_cursor };
        await otherRecipient.denied('relay_inbox', more, 'CURSOR_STALE');

        for (const task of ['Billing', 'Auth']) {
          await peers[role].call('relay_presence', { task, area: 'auth' });
          assert.equal((await recipient.call('relay_inbox')).pending_count, 0);
          await recipient.denied('relay_read', { message_id: second.message_id }, 'NOT_FOUND');
          await recipient.denied(
            'relay_reply',
            { ...id, key: randomUUID(), body: 'Late' },
            'NOT_FOUND',
          );
          await sender.denied('relay_status', id, 'NOT_FOUND');
          await sender.denied('relay_send', update(target), 'STALE_TARGET');
        }
        // A scan belongs to its reader's task. A changed sender only removes rows.
        if (role === 'recipient') await recipient.denied('relay_inbox', more, 'CURSOR_STALE');
        else assert.deepEqual((await recipient.call('relay_inbox', more)).items, []);
        const fresh = await sender.call('relay_send', update(await sender.target(recipient)));
        assert.deepEqual(
          (await recipient.call('relay_inbox')).items.map((m) => m.message_id),
          [fresh.message_id],
        );
      }),
  );
}

async function revokeDuringWait(mailbox: string) {
  // Synchronize with registration so a denial at the start cannot pass this test.
  const deadline = performance.now() + 3000;
  while ((await admin({ op: 'doctor' })).waiting !== 1) {
    assert.ok(performance.now() < deadline, 'Wait was never registered');
    await delay(10);
  }
  await admin({ op: 'control', mailbox_id: mailbox, action: 'revoke' });
  // The broker must release the waiter at revocation, before its normal timeout.
  const status = await admin({ op: 'doctor' });
  assert.equal(status.waiting, 0);
  assert.equal(status.pending, 0);
  assert.equal(status.wake, 'off');
}

test('revoking a recipient interrupts a live receipt wait and leaves the other pair usable', async () =>
  withBroker(async (fixture) => {
    const { sender, recipient, otherRecipient, otherSender } = await enrollPeers(fixture);
    const { message_id, event_cursor } = await sender.call(
      'relay_send',
      update(await sender.target(recipient)),
    );
    const results = await Promise.allSettled([
      sender.denied('relay_wait', { message_id, after: event_cursor, timeout_ms: 4000 }, 'NOT_FOUND'),
      revokeDuringWait(recipient.mailbox),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    await sender.denied('relay_status', { message_id }, 'NOT_FOUND');
    const fresh = await otherSender.call(
      'relay_send',
      update(await otherSender.target(otherRecipient)),
    );
    const read = await otherRecipient.call('relay_read', { message_id: fresh.message_id });
    assert.equal(read.sender, otherSender.mailbox);
  }));

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { outputs, parseTool, type ToolName } from '../src/contract.js';
import { ExchangeReceipt } from '../src/managed/receipt.js';
import { key, lab } from './lab.js';

type Data = Record<string, unknown>;
type Host = 'codex' | 'claude';

function exchange(t: TestContext, to: Host = 'claude', expected?: string) {
  const { a, b, c, d, relay } = lab(t);
  relay.control(c.id, 'revoke');
  relay.control(d.id, 'revoke');
  const from: Host = to === 'claude' ? 'codex' : 'claude';
  const hosts = { codex: a, claude: b };
  const question = 'What passed?';
  const sendKey = key();
  const replyKey = key();
  const receipt = new ExchangeReceipt(to, question, sendKey, replyKey, expected);
  async function run<N extends ToolName>(
    host: Host,
    name: N,
    args: Data = {},
    edit?: (out: Data) => Data,
  ) {
    const actor = hosts[host];
    const value = await receipt.accept(host, parseTool(name, args), async () => {
      const proof = relay.issue(actor.bound, name);
      const out =
        name === 'relay_wait'
          ? await relay.wait(proof, args, new AbortController().signal)
          : relay.call(proof, name, args);
      return edit ? edit(out) : out;
    });
    return outputs[name].parse(value) as ReturnType<(typeof outputs)[N]['parse']>;
  }
  async function denied(host: Host, name: ToolName, args: Data = {}) {
    let called = false;
    await assert.rejects(
      receipt.accept(host, parseTool(name, args), async () => {
        called = true;
        return {};
      }),
      { code: 'EXCHANGE_DENIED' },
    );
    assert.equal(called, false);
  }
  async function find() {
    const peers = await run(from, 'relay_find', to === 'claude' ? {} : { provider: to });
    return { target: peers.matches[0].target!, kind: 'question', body: question, key: sendKey };
  }
  function incomplete() {
    assert.equal(receipt.complete(), false);
    assert.throws(() => receipt.finish(), { code: 'EXCHANGE_INCOMPLETE' });
  }
  return { to, from, receipt, run, find, denied, incomplete, replyKey };
}

for (const to of ['codex', 'claude'] as const) {
  test(
    'a complete managed question to ' + to + ' requires both hosts to confirm delivery',
    async (t) => {
      const answer = 'The unit tests passed.';
      const { from, run, receipt, find, incomplete, replyKey } = exchange(
        t,
        to,
        to === 'codex' ? answer : undefined,
      );
      assert.equal(receipt.sent(), false);
      const stored = await run(from, 'relay_send', await find());
      assert.equal(receipt.sent(), true);
      const id = { message_id: stored.message_id };
      await run(from, 'relay_status', id);
      await run(from, 'relay_inbox');
      const waiting = run(from, 'relay_wait', { ...id, after: stored.event_cursor, timeout_ms: 500 });
      await run(to, 'relay_inbox');
      await run(to, 'relay_read', id);
      await run(to, 'relay_ack', { ...id, decision: 'accepted' });
      assert.equal((await waiting).timeout, false);
      await run(from, 'relay_status', id);
      const reply = await run(to, 'relay_reply', { ...id, key: replyKey, body: answer });
      assert.equal(receipt.outcomeDone, false);
      await run(from, 'relay_inbox');
      await run(from, 'relay_inbox');
      await run(from, 'relay_read', { message_id: reply.message_id });
      const seen = () => run(from, 'relay_ack', { message_id: reply.message_id, decision: 'seen' });
      const status = () => run(from, 'relay_status', id);
      if (to === 'codex') await seen();
      else await status();
      await run(to, 'relay_ack', { ...id, outcome: 'done' });
      assert.equal(receipt.outcomeDone, true);
      incomplete();
      if (to === 'claude') {
        await status();
        incomplete();
        await seen();
      } else await status();
      assert.equal(receipt.complete(), true);
      assert.deepEqual(receipt.finish(), { untrusted_answer: answer });
    },
  );
}

test('only one authorized question and its intended reply can reach the broker', async (t) => {
  const { to, from, run, find, receipt, denied, incomplete, replyKey } = exchange(t, 'claude', 'Yes');
  await denied(to, 'relay_find');
  await denied(from, 'relay_inbox');
  await denied(from, 'relay_find', { provider: from });
  await denied(from, 'relay_presence', { task: 'New', area: 'new' });
  const send = await find();
  for (const change of [
    { kind: 'change' },
    { body: 'Different' },
    { key: key() },
    { target: key() },
    { allow_offline: true },
  ]) {
    await denied(from, 'relay_send', { ...send, ...change });
  }
  await denied(to, 'relay_send', send);
  const [first, second] = await Promise.allSettled([
    run(from, 'relay_send', send),
    run(from, 'relay_send', send),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(second.reason.code, 'EXCHANGE_DENIED');
  const id = { message_id: first.value.message_id };
  await denied(to, 'relay_read', id);
  await denied(to, 'relay_wait', id);
  await denied(from, 'relay_wait', { message_id: key() });
  await run(to, 'relay_inbox');
  await denied(to, 'relay_read', { message_id: key() });
  await run(to, 'relay_read', id);
  const reply = { ...id, key: replyKey, body: 'Yes' };
  await denied(to, 'relay_reply', reply);
  await denied(to, 'relay_ack', { ...id, decision: 'seen' });
  await run(to, 'relay_ack', { ...id, decision: 'accepted' });
  await denied(to, 'relay_ack', { ...id, outcome: 'done' });
  await denied(to, 'relay_reply', { ...reply, body: 'No' });
  await denied(to, 'relay_reply', { ...reply, key: key() });
  await denied(to, 'relay_reply', { ...reply, message_id: key() });
  await run(to, 'relay_reply', reply);
  await denied(to, 'relay_reply', reply);
  await denied(from, 'relay_send', send);
  assert.ok(receipt.sent());
  incomplete();
});

test('bad discovery, provider diagnostics and inconsistent receipts cannot become evidence', async (t) => {
  const { from, to, run, receipt, find, incomplete, replyKey } = exchange(t);
  const invalid = { code: 'EXCHANGE_INVALID', message: 'EXCHANGE_INVALID' };
  await assert.rejects(
    receipt.accept(from, parseTool('relay_find', {}), async () => {
      throw new Error('Private diagnostic');
    }),
    invalid,
  );
  for (const mismatch of [
    { ambiguous: true },
    { discovery_complete: false },
    { private: 'sensitive' },
  ]) {
    await assert.rejects(
      run(from, 'relay_find', {}, (out) => ({ ...out, ...mismatch })),
      invalid,
    );
  }
  const { message_id } = await run(from, 'relay_send', await find());
  const id = { message_id };
  await run(to, 'relay_inbox');
  await assert.rejects(
    run(to, 'relay_read', id, (out) => ({ ...out, untrusted_body: 'Other question' })),
    invalid,
  );
  await run(to, 'relay_read', id);
  await run(to, 'relay_ack', { ...id, decision: 'accepted' });
  const args = { ...id, body: 'Done', key: replyKey };
  await assert.rejects(
    run(to, 'relay_reply', args, (out) => ({ ...out, parent: key() })),
    invalid,
  );
  const reply = await run(to, 'relay_reply', args);
  await run(to, 'relay_ack', { ...id, outcome: 'done' });
  await run(from, 'relay_inbox');
  await run(from, 'relay_read', { message_id: reply.message_id });
  await run(from, 'relay_ack', { message_id: reply.message_id, decision: 'seen' });
  for (const mismatch of [{ reply_ids: [key()] }, { outcome: 'failed' }, { completed_at: null }]) {
    await assert.rejects(
      run(from, 'relay_status', id, (out) => ({ ...out, ...mismatch })),
      invalid,
    );
    incomplete();
  }
});

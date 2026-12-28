import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CallGate, hookClaim } from '../src/managed/gate.js';
import { isolated } from '../src/managed/exchange.js';
import { startBroker } from '../src/managed/broker.js';
import { prompts } from '../src/managed/prompts.js';

const owner = { pid: 9111, session: randomUUID() };
const cwd = '/isolated';
const raw = {
  hook_event_name: 'PreToolUse',
  session_id: owner.session,
  cwd,
  tool_name: 'mcp__tandem__relay_find',
  tool_use_id: 'one',
  tool_input: {},
  mcp_server: { name: 'tandem', source: 'dynamic' },
  transcript_path: 'never-log',
};
const request = { ...owner, ref: 'one', name: 'relay_find', args: {} };
const claim = hookClaim(raw, owner.pid, owner.session);
test('only a current Claude root at the dynamic server can claim a call', () => {
  assert.deepEqual(claim, { ...request, cwd });
  for (const change of [
    { agent_id: 'foreign' },
    { agent_type: 'worker' },
    { teammate_name: 'child' },
    { parent_tool_use_id: 'old' },
    { hook_event_name: 'PostToolUse' },
    { mcp_server: { name: 'tandem', source: 'project' } },
    { session_id: randomUUID() },
    { tool_name: 'mcp__other__relay_find' },
  ]) {
    assert.throws(
      () => hookClaim({ ...raw, ...change }, owner.pid, owner.session),
      /IDENTITY_UNVERIFIED/,
    );
  }
});
test('hooks must match a unique model announcement, parent, checkout and session', () => {
  const gate = new CallGate(cwd, 'claude', () => owner);
  assert.throws(() => gate.grant(claim, 'claude'));
  gate.announce('one', 'relay_find', {});
  for (const change of [{ cwd: '/other' }, { pid: 9112 }, { session: randomUUID() }]) {
    assert.throws(() => gate.grant({ ...claim, ...change }, 'claude'));
  }
  gate.grant(claim, 'claude');
  assert.throws(() => gate.announce('one', 'relay_find', {}));
  assert.throws(() => gate.grant(claim, 'claude'));
  assert.deepEqual(gate.consume(request), { name: 'relay_find', args: {} });
  assert.throws(() => gate.consume(request));
});
test('substituted arguments and aged grants cannot be reused', () => {
  let now = 0;
  const gate = new CallGate(
    cwd,
    'codex',
    () => owner,
    () => now,
  );
  assert.throws(() => gate.grant(claim, 'claude'));
  gate.grant(request, 'codex');
  assert.throws(() => gate.consume({ ...request, args: { provider: 'codex' } }));
  assert.throws(() => gate.consume(request));
  const aged = { ...request, ref: 'later' };
  gate.grant(aged, 'codex');
  now = 15000;
  assert.throws(() => gate.consume(aged));
});
test('a closed controller refuses a previously approved call', () => {
  let open = true;
  const gate = new CallGate(cwd, 'codex', () => (open ? owner : undefined));
  gate.grant(request, 'codex');
  open = false;
  assert.throws(() => gate.consume(request));
});
test('receiver never gets the challenge or question in the prompt', () => {
  const secret = randomUUID();
  for (const challenge of [true, false]) {
    const p = prompts('codex', secret, 'a', 'b', challenge);
    assert.ok(!p.receive.includes(secret) && !p.confirm.includes(secret));
    assert.ok(p.send.includes(secret) && p.combined.includes(secret));
  }
});
test('isolated broker starts, refuses missing evidence and cleans up after an exception', async () => {
  let path = '';
  await assert.rejects(
    isolated(async (root, cwd, releases) => {
      path = root;
      const b = await startBroker(root, cwd);
      releases.push(b.close);
      const a = await b.enroll('codex', randomUUID());
      const c = await b.enroll('claude', randomUUID());
      await assert.rejects(b.audit(a.mailbox, c.mailbox));
      throw new Error('cancel');
    }),
    /cancel/,
  );
  assert.ok(path && !existsSync(path));
});
test('malformed questions and destinations fail before any model contact', () => {
  const cli = join(import.meta.dirname, '../src/tandem.js');
  for (const [target, data] of [
    ['claude', ''],
    ['codex', 'Bearer never-log-12345'],
    ['codex', 'x'.repeat(8195)],
    ['claude', 'do\u0000this'],
    ['unknown', 'private'],
  ] as const) {
    const out = spawnSync(process.execPath, [cli, 'ask', '--to', target], {
      input: data,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(out.status, 1);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, /^\{"error":"(INVALID_ARGUMENT|SIZE_LIMIT)","verified":false\}\n$/);
  }
});

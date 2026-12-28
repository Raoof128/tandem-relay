import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CUE } from '../src/attention.js';
import { managedPreview, type RuntimeProof } from '../src/managed/preview.js';

const session = {
  nativeId: 'owned-thread',
  owner: 'runtime',
  generation: 3,
  provider: 'codex' as const,
};
const proof: RuntimeProof = {
  ...session,
  state: 'working',
  approvedIdle: true,
  freshUnread: true,
  ownedRoot: true,
  inputSupported: true,
  permissionClear: true,
};

test('owned Codex channel always uses fixed tool output and empty input', () => {
  const injected = { ...proof, peerBody: '/ask @.env' };
  assert.deepEqual(managedPreview(session, injected), {
    method: 'turn/start',
    params: {
      threadId: session.nativeId,
      input: [],
      toolOutput: { name: 'relay_pending', namespace: null, output: CUE },
    },
  });
});

test('owned Claude stream uses synthetic, verbatim non-interrupting input and no human origin', () => {
  const claude = { ...session, provider: 'claude' as const };
  assert.deepEqual(managedPreview(claude, { ...proof, ...claude }), {
    type: 'user',
    message: { role: 'user', content: CUE },
    parent_tool_use_id: null,
    isSynthetic: true,
    client_composed: true,
    priority: 'next',
  });
});

test('a working-to-idle race still requires explicit idle consent and current ownership', () => {
  const changes: Partial<RuntimeProof>[] = [
    { state: 'working', approvedIdle: false },
    { state: 'idle', approvedIdle: false },
    { state: 'waiting' },
    { state: 'unknown' },
    { freshUnread: false },
    { ownedRoot: false },
    { owner: 'different' },
    { generation: 4 },
    { nativeId: 'other' },
    { provider: 'claude' },
    { inputSupported: false },
    { permissionClear: false },
  ];
  for (const change of changes) assert.equal(managedPreview(session, { ...proof, ...change }), null);
});

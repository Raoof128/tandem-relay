import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CUE } from '../src/attention.js';
import { queuePreview, queueOutcome, type QueueObservation } from '../src/adapters/codex.js';

const pin = {
  binary: '/opt/trusted/bin/codex',
  binaryIdentity: 'binary-inode',
  socket: '/private/run/relay/daemon.sock',
  socketIdentity: 'socket-inode',
  threadId: '12345678-1234-4123-9123-123456789abc',
  workspace: 'worktree',
  account: 'profile',
  server: 'server',
};
const healthy: QueueObservation = {
  ...pin,
  privateSocket: true,
  pinnedBinary: true,
  explicitEndpointOnly: true,
  optedIn: true,
  loadedRoot: true,
  verifiedOwner: true,
  state: 'idle',
};

test('queue argv contains only an explicit local endpoint, exact UUID and static cue', () => {
  const calls: string[][] = [];
  const fakeCli = (argv: string[]) => calls.push(argv);
  const injected = { ...healthy, title: 'Title', body: '/command @.env $(echo test)' };
  const preview = queuePreview(pin, injected);
  assert.ok(preview);
  fakeCli(preview);
  assert.deepEqual(calls, [
    [
      pin.binary,
      '--remote',
      'unix://' + pin.socket,
      'queue',
      '--thread',
      pin.threadId,
      '--message',
      CUE,
    ],
  ]);
});

test('mismatched owner, pending approval, replacement, remote, missing or default endpoint deny queue', () => {
  const changes: Partial<QueueObservation>[] = [
    { account: 'stale' },
    { workspace: 'other' },
    { server: 'other' },
    { state: 'waiting' },
    { state: 'offline' },
    { state: 'unknown' },
    { explicitEndpointOnly: false },
    { loadedRoot: false },
    { optedIn: false },
    { privateSocket: false },
    { pinnedBinary: false },
    { socketIdentity: 'replaced' },
    { binaryIdentity: 'replaced' },
    { verifiedOwner: false },
  ];
  for (const change of changes) assert.equal(queuePreview(pin, { ...healthy, ...change }), null);
  for (const change of [
    { threadId: 'Auth' },
    { threadId: '--last' },
    { binary: 'codex' },
    { socket: '' },
    { socket: 'unix://' },
    { socket: 'ws://localhost:1234' },
    { socket: '/tmp/../unsafe' },
    { socket: '/tmp/chat?fallback=true' },
    { account: '' },
  ]) {
    assert.equal(queuePreview({ ...pin, ...change }, { ...healthy, ...change }), null);
  }
  assert.equal(queuePreview(pin, undefined), null);
});

test('absence of confirmation or warning on exit zero leaves queue submission uncertain', () => {
  assert.equal(queueOutcome({ code: 0, warning: false }), 'sent');
  for (const result of [
    undefined,
    { code: null, warning: false },
    { code: 0, warning: true },
    { code: 1, warning: false },
  ]) {
    assert.equal(queueOutcome(result), 'uncertain');
  }
});

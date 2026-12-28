import { RelayError } from '../src/errors.js';
import { serveMcp } from '../src/mcp.js';

let aborted = false;
let body = '';
await serveMcp(async (call, meta, signal) => {
  if (meta.threadId === 'throw') throw new Error('secret-canary');
  const mailbox =
    meta.threadId === 'first' || meta.threadId === 'extra'
      ? 'mb_a'
      : meta['claudecode/toolUseId'] === 'second'
        ? 'mb_b'
        : undefined;
  if (!mailbox) throw new RelayError('IDENTITY_UNVERIFIED');
  if (call.name === 'relay_send' && mailbox === 'mb_a') {
    body = call.args.body;
    return {
      message_id: 'm1',
      conversation_id: 'm1',
      attention: 'checkpoint',
      event_cursor: 'event',
      stored_at: '2026-12-28T00:00:00.000Z',
      expires_at: '2026-12-29T00:00:00.000Z',
    };
  }
  if (call.name === 'relay_read' && mailbox === 'mb_b') {
    return {
      message_id: 'm1',
      conversation_id: 'm1',
      kind: 'change',
      sender: 'mb_a',
      stored_at: '2026-12-28T00:00:00.000Z',
      untrusted_body: body,
    };
  }
  if (call.name === 'relay_presence' && call.args.task === 'roundtrip') {
    return {
      mailbox_id: mailbox,
      scope: 'scope_main',
      generation: 1,
      task_rev: 1,
      receive_mode: 'checkpoint',
      activity: 'working',
      paths: call.args.paths ?? [],
    };
  }
  if (call.name === 'relay_wait') {
    return new Promise((_, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          aborted = true;
          reject(new Error('secret-canary'));
        },
        { once: true },
      );
    });
  }
  return {
    ...(meta.threadId === 'extra' ? { secret: 'secret-canary' } : {}),
    mailbox_id: mailbox,
    scope: 'scope_main',
    generation: 1,
    task_rev: 1,
    receive_mode: 'checkpoint',
    activity: aborted ? 'idle' : 'working',
    paths: [],
  };
});

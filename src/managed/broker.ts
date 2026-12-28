import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { initState, lockState } from '../config.js';
import { parseTool, type ToolCall } from '../contract.js';
import { check, RelayError } from '../errors.js';
import { requestIpc } from '../ipc.js';
import { openStore, type Data } from '../store.js';
import type { ClientName } from './gate.js';
import * as z from 'zod/v4';

function field(data: Data, name: string) {
  const value = data[name];
  check(typeof value === 'string' && value, 'STORE_UNAVAILABLE');
  return value;
}

export async function startBroker(root: string, cwd: string) {
  const state = initState(join(root, 'state'));
  const release = lockState(state);
  try {
    openStore(state.database, true).close();
  } finally {
    release();
  }
  const child = spawn(process.execPath, [join(import.meta.dirname, '../cli.js'), 'serve'], {
    cwd,
    env: { HOME: root, RELAY_HOME: state.dir, PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const close = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2500);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  };
  const admin = (op: Data) => requestIpc(state.socket, 'admin', state.keys.admin, op);
  try {
    await new Promise<void>((resolve, reject) => {
      const failure = () => reject(new RelayError('BROKER_START_FAILED'));
      const timer = setTimeout(failure, 6000);
      child.once('error', failure);
      child.stdout.once('error', failure);
      child.once('close', () => {
        clearTimeout(timer);
        failure();
      });
      child.stdout.once('data', (bytes) => {
        clearTimeout(timer);
        if (String(bytes) === 'ready\n') resolve();
        else failure();
      });
    });
    const tree = field(await admin({ op: 'trust', cwd, directory: true }), 'tree');
    async function enroll(provider: ClientName, native: string) {
      const pending = await admin({
        op: 'join',
        provider,
        tree,
        role: 'root',
        native,
        profile: 'local',
      });
      const mailbox = field(await admin({ op: 'approve', code: field(pending, 'code') }), 'mailbox_id');
      const bound = field(await admin({ op: 'collect', nonce: field(pending, 'nonce') }), 'bound');
      async function call(tool: ToolCall, signal?: AbortSignal) {
        const proof = field(await admin({ op: 'permit', bound, name: tool.name }), 'proof');
        return requestIpc(state.socket, 'adapter', state.keys.adapter, { proof, ...tool }, signal);
      }
      const presence = await call(
        parseTool('relay_presence', { task: 'Tandem Relay', area: 'supervised' }),
      );
      check(presence.mailbox_id === mailbox, 'IDENTITY_UNVERIFIED');
      return { mailbox, call };
    }
    async function audit(from: string, to: string) {
      // Read metadata back independently of both model transcripts.
      const row = z.object({
        message_id: z.string(),
        conversation_id: z.string(),
        kind: z.string(),
        parent: z.string().nullable(),
        sender: z.string(),
        recipient: z.string(),
        fetched_at: z.iso.datetime(),
        decision: z.string(),
        outcome: z.string().nullable(),
      });
      const sent = async (id: string) =>
        z
          .array(row)
          .length(1)
          .parse((await admin({ op: 'sent', id })).items)[0];
      const [a, b] = await Promise.all([sent(from), sent(to)]);
      check(
        a.sender === from &&
          a.recipient === to &&
          a.kind === 'question' &&
          a.parent === null &&
          a.conversation_id === a.message_id &&
          a.decision === 'accepted' &&
          a.outcome === 'done' &&
          b.sender === to &&
          b.recipient === from &&
          b.kind === 'reply' &&
          b.parent === a.message_id &&
          b.conversation_id === a.message_id &&
          b.decision === 'seen' &&
          b.outcome === null,
        'AUDIT_FAILED',
      );
    }
    return { close, enroll, audit };
  } catch (error) {
    await close();
    throw error;
  }
}

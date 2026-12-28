import * as z from 'zod/v4';
import { Relay } from './broker.js';
import { loadAdapterState, loadState, lockState, recoverSocket, stateDir } from './config.js';
import { type ToolCall } from './contract.js';
import { RelayError, check } from './errors.js';
import { listenIpc, requestIpc } from './ipc.js';
import { openStore, type Data } from './store.js';

const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const op = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('trust'),
    cwd: z.string().startsWith('/').max(4096),
    directory: z.boolean().optional(),
    codex: id.optional(),
    claude: id.optional(),
  }),
  z.strictObject({ op: z.literal('bridge'), left: id, right: id, allow: z.boolean() }),
  z.strictObject({
    op: z.literal('join'),
    tree: id,
    role: z.literal('root'),
    profile: id,
    native: id,
    provider: z.enum(['codex', 'claude']),
  }),
  z.strictObject({ op: z.literal('approve'), code: z.string().regex(/^\d{8}$/) }),
  z.strictObject({ op: z.literal('collect'), nonce: id }),
  z.strictObject({ op: z.literal('permit'), bound: id, name: id }),
  z.strictObject({
    op: z.literal('control'),
    mailbox_id: id,
    action: z.enum(['hold', 'release', 'refuse', 'revoke', 'offline', 'disconnect']),
  }),
  z.strictObject({ op: z.literal('pause'), value: z.boolean() }),
  z.strictObject({ op: z.enum(['sessions', 'doctor', 'pending']) }),
  z.strictObject({ op: z.enum(['show', 'inbox', 'sent']), id }),
]);
const invocation = z.strictObject({ proof: id, name: id, args: z.unknown() });

export function operate(relay: Relay, request: unknown): Data {
  const parsed = op.safeParse(request);
  check(parsed.success, 'INVALID_ARGUMENT');
  const input = parsed.data;
  switch (input.op) {
    case 'trust':
      return relay.trust(input.cwd, input.directory, input.codex, input.claude);
    case 'bridge':
      relay.bridge(input.left, input.right, input.allow);
      return { allowed: input.allow };
    case 'join':
      return relay.join(input);
    case 'approve':
      return relay.approve(input.code);
    case 'collect':
      return { bound: relay.collect(input.nonce) };
    case 'permit':
      return { proof: relay.issue(input.bound, input.name) };
    case 'pending':
      return { pending: relay.pendingApprovals() };
    case 'control':
      relay.control(input.mailbox_id, input.action);
      return { ok: true };
    case 'pause':
      relay.pause(input.value);
      return { paused: input.value };
    case 'sessions':
      return relay.sessions();
    case 'doctor':
      return relay.doctor();
    case 'show':
    case 'inbox':
    case 'sent':
      return relay.inspect(input.op, input.id);
  }
}

export function admin(request: Data) {
  const state = loadState(stateDir());
  return requestIpc(state.socket, 'admin', state.keys.admin, request);
}

export function invoke(proof: string, call: ToolCall, signal?: AbortSignal) {
  const state = loadAdapterState(stateDir());
  return requestIpc(state.socket, 'adapter', state.key, { proof, ...call }, signal);
}

export async function serve() {
  const s = loadState(stateDir());
  const release = lockState(s);
  try {
    await recoverSocket(s);
    const db = openStore(s.database);
    try {
      const relay = new Relay(db);
      const server = await listenIpc(s.socket, s.keys, async (role, request, signal) => {
        try {
          check(!signal.aborted, 'CANCELLED');
          if (role === 'admin') return operate(relay, request);
          const parsed = invocation.safeParse(request);
          check(parsed.success, 'INVALID_ARGUMENT');
          const { proof, name, args } = parsed.data;
          if (name === 'checkpoint') return relay.reminder(proof);
          if (name !== 'relay_wait') return relay.call(proof, name, args);
          return await relay.wait(proof, args, signal);
        } catch (err) {
          if (err instanceof RelayError) throw err;
          throw new RelayError('STORE_UNAVAILABLE');
        }
      });
      const stop = Promise.withResolvers<void>();
      const close = () => stop.resolve();
      const cleanup = setInterval(() => {
        try {
          relay.cleanup();
        } catch {
          process.exitCode = 1;
          close();
        }
      }, 60000);
      try {
        process.once('SIGINT', close);
        process.once('SIGTERM', close);
        process.stdout.write('ready\n');
        await stop.promise;
      } finally {
        clearInterval(cleanup);
        process.off('SIGINT', close);
        process.off('SIGTERM', close);
        await server.close();
      }
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

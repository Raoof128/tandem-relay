import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, linkSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, Socket } from 'node:net';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { RelayError } from './errors.js';

type Role = 'admin' | 'adapter';
type Result = Record<string, unknown>;
type Handler = (role: Role, request: unknown, signal: AbortSignal) => Promise<Result>;
type Direction = 'request' | 'result' | 'error';

const FRAME_BYTES = 65_536;
// Reserve space for the IV, tag, proof, JSON framing, newline and base64 expansion.
export const IPC_PAYLOAD_BYTES = 48_900;
const MAX_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;
const AUTH_MS = 3_000;
const REQUEST_MS = 24_000; // Includes the longest permitted wait (20 s).
const codes = new Set([
  'PENDING_APPROVAL',
  'IDENTITY_UNVERIFIED',
  'STALE_TARGET',
  'UNAVAILABLE',
  'IDEMPOTENCY_CONFLICT',
  'INVALID_STATE',
  'EXPIRED',
  'LIMITED',
  'STORE_UNAVAILABLE',
  'NOT_FOUND',
  'CONFLICT',
  'CURSOR_STALE',
  'INVALID_ARGUMENT',
  'CANCELLED',
  'SIZE_LIMIT',
  'REVOKED',
  'STALE_PARENT',
  'PAUSED',
  'RATE_LIMITED',
  'UNSAFE_STATE',
  'INVALID_PATH',
  'SCOPE_UNVERIFIED',
]);

function check(valid: unknown, code = 'IDENTITY_UNVERIFIED'): asserts valid {
  if (!valid) throw new RelayError(code);
}

function safeCode(error: unknown): string {
  return error instanceof RelayError && codes.has(error.code) ? error.code : 'UNAVAILABLE';
}

function validatePath(path: string): void {
  check(
    (process.platform === 'darwin' || process.platform === 'linux') &&
      isAbsolute(path) &&
      path === normalize(path) &&
      !/[\x00-\x1f\x7f]/.test(path) &&
      Buffer.byteLength(path) <= MAX_PATH_BYTES,
    'UNSAFE_STATE',
  );
  const parent = lstatSync(dirname(path));
  check(
    parent.isDirectory() && parent.uid === process.getuid?.() && (parent.mode & 0o7777) === 0o700,
    'UNSAFE_STATE',
  );
}

// Node's portable net API does not expose peer UID on these Unix sockets.
// File ownership supplements the independent, purpose-specific proofs below.
function socketIdentity(path: string): string {
  validatePath(path);
  const stat = lstatSync(path, { bigint: true });
  check(
    stat.isSocket() &&
      Number(stat.uid) === process.getuid?.() &&
      stat.nlink === 1n &&
      (stat.mode & 0o7777n) === 0o600n,
    'UNSAFE_STATE',
  );
  return [stat.dev, stat.ino, stat.ctimeNs].join(':');
}

function frame(first: string, second: string): string {
  const line = JSON.stringify([first, second]) + '\n';
  check(Buffer.byteLength(line) <= FRAME_BYTES, 'SIZE_LIMIT');
  return line;
}

// Only one frame is valid at each step. Never buffer an unbounded line or accept
// a pipelined second request under the same proof.
function receive(socket: Socket): Promise<[string, string]> {
  return new Promise((resolve, reject) => {
    check(!socket.destroyed, 'UNAVAILABLE');
    const buffer = Buffer.allocUnsafe(FRAME_BYTES);
    let size = 0;
    function detach() {
      socket.pause();
      socket.off('data', read);
      socket.off('close', closed);
    }
    function closed() {
      detach();
      reject(new RelayError('UNAVAILABLE'));
    }
    function read(chunk: Buffer) {
      try {
        const end = chunk.indexOf(10);
        check(size + chunk.length <= FRAME_BYTES && (end < 0 || end === chunk.length - 1));
        size += chunk.copy(buffer, size);
        if (end < 0) return;
        detach();
        const tuple: unknown = JSON.parse(buffer.toString('utf8', 0, size - 1));
        check(Array.isArray(tuple) && tuple.length === 2 && tuple.every((v) => typeof v === 'string'));
        resolve([tuple[0], tuple[1]]);
      } catch {
        closed();
      }
    }
    socket.once('close', closed);
    socket.on('data', read);
    socket.resume();
  });
}

function encode(value: unknown): string {
  const json = JSON.stringify(value);
  check(typeof json === 'string', 'INVALID_ARGUMENT');
  check(Buffer.byteLength(json) <= IPC_PAYLOAD_BYTES, 'SIZE_LIMIT');
  return json;
}

function nonce(): string {
  return randomBytes(32).toString('base64url');
}

// A fresh pair of challenges binds proofs and payloads to one socket exchange.
// Direction-specific keys prevent reflection. Only authenticated plaintext is parsed.
function session(key: Buffer, role: Role, client: string, server: string) {
  check([client, server].every((n) => /^[A-Za-z0-9_-]{43}$/.test(n)));
  const context = ['repo-relay-ipc-v1', role, client, server].join('/');
  function proof(side: 'client' | 'server') {
    return createHmac('sha256', key)
      .update(context + '/' + side)
      .digest('base64url');
  }
  function subkey(direction: Direction) {
    return Buffer.from(hkdfSync('sha256', key, context, direction, 32));
  }
  return {
    proof,
    verify(side: 'client' | 'server', received: string) {
      const expected = Buffer.from(proof(side));
      const actual = Buffer.from(received);
      check(actual.length === expected.length && timingSafeEqual(actual, expected));
    },
    seal(direction: Direction, text: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', subkey(direction), iv, { authTagLength: 16 });
      return Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString(
        'base64url',
      );
    },
    open(direction: Direction, encoded: string): unknown {
      const packet = Buffer.from(encoded, 'base64url');
      check(
        packet.length > 28 &&
          packet.length <= IPC_PAYLOAD_BYTES + 28 &&
          packet.toString('base64url') === encoded,
      );
      const cipher = createDecipheriv('aes-256-gcm', subkey(direction), packet.subarray(0, 12), {
        authTagLength: 16,
      });
      cipher.setAuthTag(packet.subarray(-16));
      const data = Buffer.concat([cipher.update(packet.subarray(12, -16)), cipher.final()]);
      return JSON.parse(data.toString('utf8'));
    },
  };
}

async function respond(
  socket: Socket,
  controller: AbortController,
  keys: Record<Role, Buffer>,
  handle: Handler,
  verifySocket: () => void,
): Promise<void> {
  let deadline = setTimeout(() => socket.destroy(), AUTH_MS);
  socket.on('error', () => socket.destroy());
  socket.once('end', () => controller.abort());
  socket.once('close', () => {
    clearTimeout(deadline);
    controller.abort();
  });
  const [role, client] = await receive(socket);
  check(role === 'admin' || role === 'adapter');
  const server = nonce();
  const channel = session(keys[role], role, client, server);
  verifySocket();
  socket.write(frame(server, channel.proof('server')));
  const [proof, payload] = await receive(socket);
  channel.verify('client', proof);
  const request = channel.open('request', payload);
  verifySocket();
  check(!controller.signal.aborted && !socket.destroyed, 'CANCELLED');
  clearTimeout(deadline);
  deadline = setTimeout(() => socket.destroy(), REQUEST_MS);
  // Keep reading while the broker waits so a client disconnect cancels promptly.
  socket.once('data', () => socket.destroy());
  socket.resume();
  let reply: string;
  try {
    const result = await handle(role, request, controller.signal);
    reply = frame('result', channel.seal('result', encode(result)));
  } catch (error) {
    reply = frame('error', channel.seal('error', encode(safeCode(error))));
  }
  if (socket.destroyed || controller.signal.aborted) return;
  verifySocket();
  socket.end(reply);
  socket.destroySoon();
}

export async function listenIpc(
  path: string,
  keys: Record<Role, Buffer>,
  handle: Handler,
): Promise<{ close(): Promise<void> }> {
  const active = new Map<Socket, AbortController>();
  let identity: string | undefined;
  const server = createServer((socket) => {
    const controller = new AbortController();
    active.set(socket, controller);
    socket.once('close', () => active.delete(socket));
    void respond(socket, controller, keys, handle, () =>
      check(identity && socketIdentity(path) === identity),
    ).catch(() => socket.destroy());
  });
  server.maxConnections = 128;
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= new Promise<void>((resolve) => {
      // A server's close callback can precede individual socket close events.
      // Fence all outstanding waits before the caller can close the database.
      for (const [socket, controller] of active) {
        controller.abort();
        socket.destroy();
      }
      server.close(() => {
        try {
          if (identity && socketIdentity(path) === identity) unlinkSync(path);
        } catch {
          // Never remove an unverified replacement. The operator owns stale-path recovery.
        }
        resolve();
      });
    });
    return closing;
  }

  try {
    validatePath(path);
    check(
      keys.admin.length === 32 &&
        keys.adapter.length === 32 &&
        !timingSafeEqual(keys.admin, keys.adapter),
      'UNSAFE_STATE',
    );
    // libuv unlinks its original bind path at shutdown. Publish the fully protected
    // socket under a separate name without overwriting any pre-existing destination.
    const room = MAX_PATH_BYTES - Buffer.byteLength(dirname(path)) - 1;
    check(room >= 4, 'UNSAFE_STATE');
    const stage = join(dirname(path), nonce().slice(0, Math.min(room, 16)));
    server.listen({ path: stage, backlog: 128 });
    await once(server, 'listening');
    server.on('error', () => {
      void close();
    });
    chmodSync(stage, 0o600);
    linkSync(stage, path);
    unlinkSync(stage);
    identity = socketIdentity(path);
    return { close };
  } catch (error) {
    if (server.listening) await close();
    throw new RelayError(safeCode(error));
  }
}

export async function requestIpc(
  path: string,
  role: Role,
  key: Buffer,
  request: unknown,
  signal?: AbortSignal,
): Promise<Result> {
  const socket = new Socket();
  const abort = () => socket.destroy();
  let deadline = setTimeout(abort, AUTH_MS + 1_000);
  socket.on('error', abort);
  try {
    check(!signal?.aborted, 'CANCELLED');
    check((role === 'admin' || role === 'adapter') && key.length === 32);
    const identity = socketIdentity(path);
    const text = encode(request);
    const client = nonce();
    signal?.addEventListener('abort', abort, { once: true });
    socket.connect(path);
    socket.write(frame(role, client));
    const [server, proof] = await receive(socket);
    const channel = session(key, role, client, server);
    channel.verify('server', proof);
    check(socketIdentity(path) === identity);
    clearTimeout(deadline);
    deadline = setTimeout(abort, REQUEST_MS + 1_000);
    socket.write(frame(channel.proof('client'), channel.seal('request', text)));
    const [status, payload] = await receive(socket);
    check(status === 'result' || status === 'error');
    check(socketIdentity(path) === identity);
    check(!signal?.aborted, 'CANCELLED');
    const result = channel.open(status, payload);
    if (status === 'error') {
      throw new RelayError(typeof result === 'string' && codes.has(result) ? result : 'UNAVAILABLE');
    }
    check(result && typeof result === 'object' && !Array.isArray(result));
    return result as Result;
  } catch (error) {
    throw new RelayError(signal?.aborted ? 'CANCELLED' : safeCode(error));
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(deadline);
    socket.destroy();
  }
}

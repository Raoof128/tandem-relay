import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RelayError } from '../src/errors.js';
import { IPC_PAYLOAD_BYTES, listenIpc, requestIpc } from '../src/ipc.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-'));
  const path = join(dir, 'relay.sock');
  const keys = { admin: randomBytes(32), adapter: randomBytes(32) };
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function serve(handle: Parameters<typeof listenIpc>[2]) {
    const server = await listenIpc(path, keys, handle);
    cleanup.push(server.close);
    return server;
  }
  return { dir, path, keys, cleanup, serve };
}

test('IPC routes 100 independent simultaneous requests with authenticated roles', async (t) => {
  const { path, keys, serve } = fixture(t);
  await serve(async (role, request) => ({ role, request }));
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  await Promise.all(
    Array.from({ length: 100 }, async (_, n) => {
      const role = n % 2 ? 'admin' : 'adapter';
      const request = { n, role: 'admin', message: 'سلام\n🦉' };
      assert.deepEqual(await requestIpc(path, role, keys[role], request), { role, request });
    }),
  );
});

test('wrong purpose, missing and malformed keys never invoke a handler', async (t) => {
  const { path, keys, serve } = fixture(t);
  await assert.rejects(listenIpc(path, { ...keys, admin: keys.adapter }, async () => ({})));
  let accepted = 0;
  await serve(async () => ({ count: ++accepted }));
  for (const wrong of [keys.adapter, randomBytes(32), Buffer.alloc(0)]) {
    await assert.rejects(requestIpc(path, 'admin', wrong, {}), RelayError);
  }
  assert.equal(accepted, 0);
});

test('private directory and pinned socket are required even with valid keys', async (t) => {
  const { dir, path, keys, serve } = fixture(t);
  chmodSync(dir, 0o755);
  await assert.rejects(serve(async () => ({})));
  chmodSync(dir, 0o700);
  const broker = await serve(async () => ({ ok: true }));
  const alias = join(dir, 'alias');
  symlinkSync(path, alias);
  await assert.rejects(requestIpc(alias, 'admin', keys.admin, {}));
  chmodSync(path, 0o666);
  await assert.rejects(requestIpc(path, 'admin', keys.admin, {}));
  chmodSync(path, 0o600);
  renameSync(path, join(dir, 'moved'));
  writeFileSync(path, 'preserve this replacement', { mode: 0o600 });
  await assert.rejects(requestIpc(path, 'admin', keys.admin, {}));
  await broker.close();
  assert.equal(readFileSync(path, 'utf8'), 'preserve this replacement');
});

test('publication refuses an existing socket and checks again before disclosing a reply', async (t) => {
  const { dir, path, keys, serve } = fixture(t);
  await serve(async (_role, request) => {
    if (request === 'rotate') {
      renameSync(path, join(dir, 'retired'));
      writeFileSync(path, 'replacement');
    }
    return { value: true };
  });
  await assert.rejects(serve(async () => ({})));
  assert.deepEqual(await requestIpc(path, 'admin', keys.admin, {}), { value: true });
  await assert.rejects(requestIpc(path, 'admin', keys.admin, 'rotate'), RelayError);
});

test('stalled authentication has a fixed deadline', { timeout: 5_000 }, async (t) => {
  const { path, serve } = fixture(t);
  await serve(async () => assert.fail('incomplete authentication'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = connect(path);
  const closed = once(client, 'close');
  client.write(JSON.stringify(['admin', randomBytes(32).toString('base64url')]) + '\n');
  await once(client, 'data');
  t.mock.timers.tick(4_000);
  client.resume();
  await closed;
});

test('IPC protects payloads on the wire and old frames fail against fresh challenges', async (t) => {
  const { dir, path, keys, serve, cleanup } = fixture(t);
  let accepted = 0;
  await serve(async () => ({ count: ++accepted, token: 'private-response-value' }));
  const mirror = join(dir, 'proxy');
  const outbound: Buffer[] = [];
  const inbound: Buffer[] = [];
  const forward = createServer((peer) => {
    const upstream = connect(path);
    peer.on('data', (b) => outbound.push(b)).pipe(upstream);
    upstream.on('data', (b) => inbound.push(b)).pipe(peer);
  });
  forward.listen(mirror);
  await once(forward, 'listening');
  chmodSync(mirror, 0o600);
  cleanup.push(() => new Promise((resolve) => forward.close(() => resolve())));
  const received = await requestIpc(mirror, 'adapter', keys.adapter, {
    token: 'private-request-value',
  });
  assert.equal(received.token, 'private-response-value');
  const wire = Buffer.concat([...outbound, ...inbound]);
  assert.equal(wire.includes('private-'), false);
  assert.equal(wire.includes(keys.adapter), false);
  const [hello, request] = Buffer.concat(outbound).toString('utf8').trimEnd().split('\n');
  const replay = connect(path);
  const closed = once(replay, 'close');
  replay.write(hello + '\n');
  await once(replay, 'data');
  replay.write(request + '\n');
  await closed;
  assert.equal(accepted, 1);
});

test('encoded byte limits apply in both directions and malformed frames fail closed', async (t) => {
  const { path, keys, serve } = fixture(t);
  let accepted = 0;
  await serve(async (_role, request) => {
    accepted++;
    return (request as { big?: boolean }).big
      ? { result: '🦉'.repeat(IPC_PAYLOAD_BYTES) }
      : (request as Record<string, unknown>);
  });
  const call = (body: unknown) => requestIpc(path, 'adapter', keys.adapter, body);
  const exact = { x: 'x'.repeat(IPC_PAYLOAD_BYTES - Buffer.byteLength('{"x":""}')) };
  assert.deepEqual(await call(exact), exact);
  await assert.rejects(call({ x: exact.x + '🦉' }), RelayError);
  await assert.rejects(call({ big: true }), RelayError);
  for (const bad of ['!\n', '[]\n[]\n', 'a'.repeat(65_537), '[1,2]\n']) {
    const client = connect(path);
    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    client.on('error', () => client.destroy());
    client.write(bad);
    client.resume();
    await closed;
  }
  assert.equal(accepted, 2);
});

test('unexpected errors never expose their message or arbitrary error codes', async (t) => {
  const { path, keys, serve } = fixture(t);
  await serve(async (_role, request) => {
    if (request === 'known') throw new RelayError('STALE_TARGET');
    if (request === 'unknown') throw new RelayError('SECRET_FROM_EXCEPTION');
    throw new Error('private error with secret');
  });
  const call = (kind: string) => requestIpc(path, 'admin', keys.admin, kind);
  await assert.rejects(call('known'), { code: 'STALE_TARGET' });
  for (const kind of ['unknown', 'other']) {
    await assert.rejects(call(kind), (e) => e instanceof RelayError && !/secret/i.test(String(e)));
  }
});

test('cancelling a wait aborts the handler and does not poison the next request', async (t) => {
  const { path, keys, serve } = fixture(t);
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  await serve(async (_role, request, signal) => {
    if (request === 'wait') {
      started.resolve();
      await once(signal, 'abort');
      stopped.resolve();
    }
    return { ok: true };
  });
  const controller = new AbortController();
  const wait = requestIpc(path, 'adapter', keys.adapter, 'wait', controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(wait, RelayError);
  await stopped.promise;
  await assert.rejects(requestIpc(path, 'adapter', keys.adapter, {}, controller.signal));
  assert.deepEqual(await requestIpc(path, 'adapter', keys.adapter, {}), { ok: true });
});

test('broker shutdown fences active waits before returning control to the store owner', async (t) => {
  const { path, keys, serve } = fixture(t);
  const started = Promise.withResolvers<AbortSignal>();
  const broker = await serve(async (_role, _request, signal) => {
    started.resolve(signal);
    await once(signal, 'abort');
    return { late: true };
  });
  const pending = assert.rejects(requestIpc(path, 'adapter', keys.adapter, {}), RelayError);
  const signal = await started.promise;
  await broker.close();
  assert.equal(signal.aborted, true);
  await pending;
});

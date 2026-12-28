import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { parseTool, type ToolCall } from '../contract.js';
import { check, RelayError } from '../errors.js';
import { listenIpc } from '../ipc.js';
import { startBroker } from './broker.js';
import { runClaude } from './claude.js';
import { startCodex } from './codex.js';
import { CallGate, type ClientName } from './gate.js';
import { hosts, claudeProfile } from './hosts.js';
import { instructions, prompts, toolsFor } from './prompts.js';
import { ExchangeReceipt } from './receipt.js';

const endpoint = join(import.meta.dirname, 'endpoint.js');
const write = (path: string, body: Buffer | string) =>
  writeFileSync(path, body, { mode: 0o600, flag: 'wx' });
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
type Data = Record<string, unknown>;
type Broker = Awaited<ReturnType<typeof startBroker>>;
type Host = Awaited<ReturnType<Broker['enroll']>>;
type Owner = { pid: number; session: string };
type Release = () => Promise<void>;
const report = (s: string) => process.stderr.write('[Tandem] ' + s + '\n');

async function openChannel(
  root: string,
  host: ClientName,
  gate: CallGate,
  handle: (call: ToolCall, signal: AbortSignal) => Promise<Data>,
) {
  const dir = join(root, host);
  mkdirSync(dir, { mode: 0o700 });
  const keys = { admin: randomBytes(32), adapter: randomBytes(32) };
  write(join(dir, 'adapter.key'), keys.adapter);
  if (host === 'claude') write(join(dir, 'admin.key'), keys.admin);
  const server = await listenIpc(join(dir, 'g.sock'), keys, async (role, request, signal) => {
    try {
      if (role === 'admin') {
        check(host === 'claude', 'IDENTITY_UNVERIFIED');
        gate.grant(request, 'claude');
        return { ok: true };
      }
      return await handle(gate.consume(request), signal);
    } catch (error) {
      report(
        host + ' ' + role + ' denied ' + (error instanceof RelayError ? error.code : 'UNAVAILABLE'),
      );
      throw error;
    }
  });
  return { dir, close: server.close };
}

function configure(dir: string) {
  const configPath = join(dir, 'server.json'),
    hookPath = join(dir, 'hooks.json');
  write(
    configPath,
    JSON.stringify({
      mcpServers: { tandem: { command: process.execPath, args: [endpoint, 'claude', dir] } },
    }),
  );
  const command = 'exec ' + [process.execPath, endpoint, 'hook', dir].map(quote).join(' ');
  write(
    hookPath,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: '^mcp__tandem__relay_', hooks: [{ type: 'command', command, timeout: 8 }] },
        ],
      },
    }),
  );
  return { configPath, hookPath };
}
export async function isolated<T>(
  body: (root: string, cwd: string, releases: Release[], signal: AbortSignal) => Promise<T>,
) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'td-'));
  const cwd = join(root, 'work');
  const releases: Release[] = [];
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    mkdirSync(cwd, { mode: 0o700 });
    return await body(root, cwd, releases, controller.signal);
  } finally {
    controller.abort();
    let failed = false;
    for (const release of releases.reverse()) {
      try {
        await release();
      } catch {
        failed = true;
      }
    }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      failed = true;
    }
    check(!failed, 'CLEANUP_FAILED');
  }
}
export function doctor() {
  return isolated(async (_root, cwd, releases) => {
    const h = await hosts(cwd);
    const cx = await startCodex({
      cwd,
      binary: h.codex,
      tools: [
        {
          name: 'relay_find',
          description: 'Find peers.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      instructions,
      call: async () => {
        throw new RelayError('IDENTITY_UNVERIFIED');
      },
    });
    releases.push(cx.close);
    return {
      ...h.versions,
      signed_in: true,
      codex_isolated: true,
      model_calls: 0,
      exchange: 'untested',
    };
  });
}
export async function exchange(to: ClientName, question: string, expected?: string) {
  const sender = to === 'codex' ? 'claude' : 'codex';
  const sendKey = randomBytes(12).toString('hex'),
    replyKey = randomBytes(12).toString('hex');
  const plan = prompts(to, question, sendKey, replyKey, expected !== undefined);
  const receipt = new ExchangeReceipt(to, question, sendKey, replyKey, expected);
  report(sender + ' to ' + to + ' / fresh signed-in sessions');
  return isolated(async (root, cwd, releases, signal) => {
    const h = await hosts(cwd);
    const broker = await startBroker(root, cwd);
    releases.push(broker.close);
    const sid = randomUUID();
    let cxOwner: Owner | undefined, clOwner: Owner | undefined;
    const owners = {
      codex: new CallGate(cwd, 'codex', () => cxOwner),
      claude: new CallGate(cwd, 'claude', () => clOwner),
    };
    const enrolled = Promise.withResolvers<Record<ClientName, Host>>();
    const requested = Promise.withResolvers<void>(),
      answered = Promise.withResolvers<void>();
    const counts = { codex: 0, claude: 0 };
    const cancel = new AbortController();
    const abort = AbortSignal.any([signal, cancel.signal]);
    const processCall = (host: ClientName) => async (call: ToolCall, callSignal: AbortSignal) => {
      const active = AbortSignal.any([abort, callSignal]);
      const peers = await enrolled.promise;
      active.throwIfAborted();
      if (host === 'claude')
        check((await claudeProfile(h.claude, cwd)) === h.profile, 'IDENTITY_UNVERIFIED');
      // Do not serialize a pending inbox behind the transaction it is waiting for.
      if (call.name === 'relay_inbox' || call.name === 'relay_status') {
        const event = host === to ? requested : answered;
        await Promise.race([event.promise, delay(13500, undefined, { signal: active, ref: false })]);
      }
      active.throwIfAborted();
      const response = await receipt.accept(host, call, () => peers[host].call(call, active));
      if (host === 'claude')
        check(clOwner && (await claudeProfile(h.claude, cwd)) === h.profile, 'IDENTITY_UNVERIFIED');
      active.throwIfAborted();
      if (receipt.sent()) requested.resolve();
      if (receipt.outcomeDone) answered.resolve();
      counts[host]++;
      report(host + ' ' + call.name + ' verified');
      return response;
    };
    const codex = await openChannel(root, 'codex', owners.codex, processCall('codex'));
    releases.push(codex.close);
    const claude = await openChannel(root, 'claude', owners.claude, processCall('claude'));
    releases.push(claude.close);
    const mcp = new Client({ name: 'tandem-relay-controller', version: '0.5.0' });
    releases.push(() => mcp.close());
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [endpoint, 'codex', codex.dir],
        cwd,
        env: { HOME: root, PATH: '/usr/bin:/bin' },
        stderr: 'ignore',
      }),
    );
    const allowed = toolsFor(to === 'codex');
    const { tools } = await mcp.listTools();
    const cx = await startCodex({
      cwd,
      binary: h.codex,
      instructions,
      tools: tools
        .filter((t) => allowed.includes(t.name))
        .map((t) => ({
          name: t.name,
          description: t.description ?? t.name,
          inputSchema: t.inputSchema,
        })),
      call: async (name, args, callSignal) => {
        check(cxOwner && !abort.aborted, 'IDENTITY_UNVERIFIED');
        const ref = randomUUID();
        owners.codex.grant({ ...cxOwner, ref, name, args }, 'codex');
        const result = await mcp.callTool(
          {
            name,
            arguments: parseTool(name, args).args,
            _meta: { threadId: cxOwner.session, tandemCall: ref },
          },
          { signal: AbortSignal.any([abort, callSignal]) },
        );
        check(!result.isError && result.structuredContent, 'MCP_CALL_FAILED');
        return result.structuredContent as Data;
      },
    });
    releases.push(cx.close);
    cxOwner = { pid: process.pid, session: cx.id };
    report('Codex isolated root ready');
    const ready = Promise.withResolvers<void>();
    let pid = 0;
    abort.throwIfAborted();
    const run = runClaude({
      cwd,
      binary: h.claude,
      sessionId: sid,
      instructions,
      prompt: to === 'claude' ? plan.receive : plan.combined,
      ...configure(claude.dir),
      tools: toolsFor(to === 'claude'),
      signal: abort,
      onTool: (ref, name, input) => owners.claude.announce(ref, name, input),
      onSpawn: (id) => {
        pid = id;
      },
      onReady: () => {
        clOwner = { pid, session: sid };
        ready.resolve();
        report('Claude restricted root ready');
      },
    });
    const interrupted = Promise.withResolvers<never>();
    const interrupt = () => interrupted.reject(new RelayError('CANCELLED'));
    abort.addEventListener('abort', interrupt, { once: true });
    const supervise = async () => {
      await ready.promise;
      abort.throwIfAborted();
      const codex = await broker.enroll('codex', cx.id);
      abort.throwIfAborted();
      const claude = await broker.enroll('claude', sid);
      abort.throwIfAborted();
      const pair = { codex, claude };
      enrolled.resolve(pair);
      if (to === 'claude') {
        await cx.turn(plan.send);
        check(receipt.sent(), 'QUESTION_MISSING');
        await run;
        check(receipt.outcomeDone, 'ANSWER_MISSING');
        await cx.turn(plan.confirm);
      } else {
        await requested.promise;
        abort.throwIfAborted();
        await cx.turn(plan.receive);
      }
      return pair;
    };
    const completed = run.then(() => {
      check(to === 'claude' ? receipt.outcomeDone : receipt.complete(), 'CLAUDE_EXCHANGE_INCOMPLETE');
      clOwner = undefined;
    });
    try {
      const [pair] = await Promise.race([Promise.all([supervise(), completed]), interrupted.promise]);
      check((await claudeProfile(h.claude, cwd)) === h.profile, 'IDENTITY_UNVERIFIED');
      const result = receipt.finish();
      await broker.audit(pair[sender].mailbox, pair[to].mailbox);
      report('broker records verified');
      return {
        from: sender,
        to,
        verified: true,
        calls: counts,
        original: 'accepted/done',
        reply: 'linked/read/seen',
        ...(expected === undefined ? result : { challenge: 'matched' }),
      };
    } finally {
      abort.removeEventListener('abort', interrupt);
      cancel.abort();
      await run.catch(() => {});
      cxOwner = undefined;
      clOwner = undefined;
    }
  });
}

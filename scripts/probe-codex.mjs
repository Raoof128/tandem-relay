// Opt-in, isolated direct App Server calls. Never expose this fixture as a Relay adapter.
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

function comparisonTag(instance, id) {
  return createHash('sha256').update(instance).update(id).digest('hex');
}

function instrument() {
  const instance = randomUUID();
  serveStdio(
    () => {
      const server = new McpServer({ name: 'probe', version: '1.0.0' });
      server.registerTool('probe', { inputSchema: z.strictObject({}) }, (_, { mcpReq }) => {
        // Compare ephemeral IDs in memory without including them in tool results.
        // The per-process tag separates runs. It grants no authority.
        const id = mcpReq._meta?.threadId;
        const observed = {
          instance,
          tag: typeof id === 'string' ? comparisonTag(instance, id) : null,
          modern: mcpReq.envelope?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28',
        };
        return { content: [{ type: 'text', text: JSON.stringify(observed) }] };
      });
      return server;
    },
    { transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 65536 }) },
  );
}

async function relayFixture() {
  const { serveMcp } = await import('../dist/src/mcp.js');
  const instance = randomUUID();
  // Exercise Relay's actual stdio decoder and schema. No broker or mailbox
  // exists. The only allowed operation returns two comparison tags.
  await serveMcp(async (call, meta) => {
    if (call.name !== 'relay_presence' || typeof meta.threadId !== 'string') {
      throw new Error('Unsupported fixture call');
    }
    return {
      mailbox_id: comparisonTag(instance, meta.threadId),
      scope: instance,
      generation: 1,
      task_rev: 1,
      receive_mode: 'probe',
      activity: 'idle',
      paths: [],
    };
  });
}

async function run(binary, home, evidence) {
  const root = join(home, 'fixture');
  const config = join(home, '.codex');
  mkdirSync(root);
  mkdirSync(config);
  writeFileSync(
    join(config, 'config.toml'),
    [
      'cli_auth_credentials_store = "file"',
      'check_for_update_on_startup = false',
      'model_provider = "probe"',
      'model = "local-probe"',
      '[model_providers.probe]',
      'name = "Local probe"',
      'base_url = "http://127.0.0.1:1/v1"',
      'wire_api = "responses"',
      '[analytics]',
      'enabled = false',
      '[mcp_servers.fixture]',
      'command = ' + JSON.stringify(process.execPath),
      'args = ' + JSON.stringify([import.meta.filename, '--instrument']),
      'required = true',
      '[mcp_servers.relay_fixture]',
      'command = ' + JSON.stringify(process.execPath),
      'args = ' + JSON.stringify([import.meta.filename, '--relay-fixture']),
      'required = true',
      '[mcp_servers.relay_unverified]',
      'command = ' + JSON.stringify(process.execPath),
      'args = ' +
        JSON.stringify([join(import.meta.dirname, '../dist/src/cli.js'), 'stdio', '--host', 'codex']),
      'required = true',
    ].join('\n'),
  );
  const child = spawn(binary, ['app-server', '--stdio'], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'ignore'],
    shell: false,
    env: { HOME: home, CODEX_HOME: config, PATH: '/usr/bin:/bin', TMPDIR: home, LANG: 'C' },
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const pending = new Map();
  let stopped = false;
  const fail = () => {
    if (stopped) return;
    stopped = true;
    for (const { reject } of pending.values()) reject(new Error('Unverified'));
    pending.clear();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  child.on('error', fail);
  child.on('exit', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  let nextId = 1;
  let buffer = '';
  let bytes = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 2_097_152) return fail();
    buffer += chunk;
    try {
      while (buffer.includes('\n')) {
        const end = buffer.indexOf('\n');
        const data = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        // Approval requests and other server-initiated RPCs are never answered.
        if (data.method && data.id != null) return fail();
        const request = pending.get(data.id);
        if (!request) continue;
        if (data.error || !data.result) return fail();
        pending.delete(data.id);
        request.resolve(data.result);
      }
    } catch {
      fail();
    }
  });
  function call(method, params) {
    if (stopped) throw new Error('Probe stopped');
    evidence.step = method;
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  const timer = setTimeout(fail, 25_000);
  try {
    await call('initialize', {
      clientInfo: { name: 'relay_probe', version: '1.0.0' },
      capabilities: {},
    });
    child.stdin.write('{"method":"initialized"}\n');
    const listed = await call('thread/list', {
      currentAccountOnly: true,
      useStateDbOnly: true,
      archived: false,
      cwd: [root],
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
      limit: 50,
    });
    const before = await call('thread/loaded/list', {});
    evidence.empty =
      listed.data.length === 0 && before.data.length === 0 && !listed.nextCursor && !before.nextCursor;
    if (!evidence.empty) throw new Error('Unexpected profile state');
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const { thread } = await call('thread/start', {
        cwd: root,
        ephemeral: true,
        sandbox: 'read-only',
      });
      if (
        thread.cwd !== root ||
        thread.parentThreadId !== null ||
        !thread.ephemeral ||
        typeof thread.id !== 'string' ||
        !thread.id ||
        ids.includes(thread.id)
      ) {
        throw new Error('Unexpected thread state');
      }
      ids.push(thread.id);
    }
    const loaded = await call('thread/loaded/list', {});
    evidence.twoLoadedRoots = loaded.data.length === 2 && ids.every((id) => loaded.data.includes(id));
    if (!evidence.twoLoadedRoots) throw new Error('Unexpected owner');
    const responses = await Promise.all(
      ids.map((threadId) =>
        call('mcpServer/tool/call', { threadId, server: 'fixture', tool: 'probe', arguments: {} }),
      ),
    );
    const meta = responses.map((r) => JSON.parse(r.content[0].text));
    evidence.threadIdMatched = meta.every((m, i) => m.tag === comparisonTag(m.instance, ids[i]));
    evidence.sharedInstance = !!meta[0].instance && meta[0].instance === meta[1].instance;
    evidence.modernEnvelope = meta.every((m) => m.modern === true);
    const relay = await Promise.all(
      ids.map((threadId) =>
        call('mcpServer/tool/call', {
          threadId,
          server: 'relay_fixture',
          tool: 'relay_presence',
          arguments: { task: 'Auth', area: 'auth' },
        }),
      ),
    );
    const tags = relay.map((r) => r.structuredContent ?? JSON.parse(r.content[0].text));
    evidence.relayThreadIdMatched = tags.every(
      (m, i) => !relay[i].isError && m.mailbox_id === comparisonTag(m.scope, ids[i]),
    );
    evidence.relaySharedInstance = !!tags[0].scope && tags[0].scope === tags[1].scope;
    // A matching metadata field alone must not unlock a real Relay tool.
    const denied = await Promise.all(
      ids.map((threadId) =>
        call('mcpServer/tool/call', {
          threadId,
          server: 'relay_unverified',
          tool: 'relay_inbox',
          arguments: {},
        }),
      ),
    );
    evidence.unenrolledDenied = denied.every(
      (r) => r.isError === true && JSON.parse(r.content[0].text).code === 'IDENTITY_UNVERIFIED',
    );
    evidence.step = 'complete';
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const forceExit = setTimeout(fail, 1500);
    await closed;
    clearTimeout(forceExit);
  }
}

if (process.argv[2] === '--instrument') {
  instrument();
} else if (process.argv[2] === '--relay-fixture') {
  try {
    await relayFixture();
  } catch {
    process.exitCode = 1;
  }
} else {
  process.umask(0o077);
  const evidence = { step: 'preflight', identityVerified: false, wakeEnabled: false };
  let home;
  try {
    if (process.argv.length !== 3 || !isAbsolute(process.argv[2]))
      throw new Error('Expected absolute path');
    const binary = realpathSync(process.argv[2]);
    const stat = statSync(binary);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || ![0, process.getuid()].includes(stat.uid))
      throw new Error('Unsafe executable');
    home = mkdtempSync(join(tmpdir(), 'relay-codex-'));
    await run(binary, realpathSync(home), evidence);
    if (!evidence.threadIdMatched || !evidence.relayThreadIdMatched || !evidence.unenrolledDenied) {
      process.exitCode = 1;
    }
  } catch {
    process.exitCode = 1;
  } finally {
    try {
      if (home) rmSync(home, { recursive: true, maxRetries: 2 });
    } catch {
      evidence.cleanupFailed = true;
      process.exitCode = 1;
    }
    console.log(JSON.stringify(evidence));
  }
}

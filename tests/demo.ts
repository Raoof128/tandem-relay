import assert from 'node:assert/strict';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { outputs, type ToolName } from '../src/contract.js';
import { admin } from '../src/service.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const adapter = fileURLToPath(new URL('./fixture-adapter.js', import.meta.url));
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'relay-fixture', version: '1' },
};
const deadline = 6_000;
type Data = Record<string, unknown>;
type Response = {
  id: number;
  result?: {
    isError?: boolean;
    content?: { text: string }[];
    structuredContent?: Data;
    tools?: unknown[];
  };
};

function field(record: Data, name: string) {
  const value = record[name];
  assert.ok(typeof value === 'string' && value.length > 0, 'Missing ' + name);
  return value;
}

async function bounded<T>(task: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Fixture timed out')), deadline);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stop(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = once(child, 'close');
  child.kill(signal);
  try {
    await bounded(exited);
  } catch {
    child.kill('SIGKILL');
    await bounded(exited);
  }
}

// Each host has a real, long-lived stdio server. The disposable operator alone
// holds the binding. The adapter receives just one proof over Node's IPC pipe.
class Session {
  readonly native = randomUUID();
  readonly output: AsyncIterator<string>;
  private requestId = 0;
  private bound = '';
  mailbox = '';

  constructor(
    readonly child: ChildProcess,
    readonly provider: 'codex' | 'claude',
    readonly label: string,
  ) {
    this.output = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  }

  private async rpc(method: string, params: Data = {}, identity: Data = {}) {
    const id = ++this.requestId;
    const frame = {
      jsonrpc: '2.0',
      id,
      method,
      params: { ...params, _meta: { ...meta, ...identity } },
    };
    this.child.stdin!.write(JSON.stringify(frame) + '\n');
    const { value } = await bounded(this.output.next());
    assert.ok(typeof value === 'string', 'Missing stdio response');
    const response = JSON.parse(value) as Response;
    assert.equal(response.id, id);
    assert.ok(response.result, 'Unexpected MCP protocol error');
    return response.result;
  }

  async enroll(tree: string) {
    if (!this.mailbox) {
      await this.rpc('server/discover');
      assert.equal((await this.rpc('tools/list')).tools?.length, 10);
    }
    const pending = await admin({
      op: 'join',
      tree,
      role: 'root',
      profile: 'local',
      provider: this.provider,
      native: this.native,
    });
    const approved = await admin({ op: 'approve', code: field(pending, 'code') });
    const id = field(approved, 'mailbox_id');
    if (this.mailbox) assert.equal(id, this.mailbox);
    this.mailbox = id;
    this.bound = field(await admin({ op: 'collect', nonce: field(pending, 'nonce') }), 'bound');
    const presence = await this.call('relay_presence', {
      task: 'Auth',
      area: 'auth',
      activity: 'working',
    });
    assert.equal(presence.mailbox_id, id);
    assert.equal(presence.receive_mode, 'checkpoint');
  }

  async permit(name: ToolName) {
    return field(await admin({ op: 'permit', bound: this.bound, name }), 'proof');
  }

  private async raw(name: ToolName, args: Data, mismatch = false) {
    const { provider, child, bound } = this;
    const reference = provider === 'codex' ? this.native : randomUUID();
    const key = provider === 'codex' ? 'threadId' : 'claudecode/toolUseId';
    const proof = await this.permit(name);
    const armed = once(child, 'message', { signal: AbortSignal.timeout(deadline) });
    child.send({ provider, reference, name, proof });
    assert.equal((await armed)[0], 'armed');
    const result = await this.rpc(
      'tools/call',
      { name, arguments: args },
      { [key]: mismatch ? randomUUID() : reference },
    );
    // The public MCP schema may reject a call before the fixture callback
    // runs. Retire its unused one-shot grant before accepting more input.
    if (result.isError) {
      const cleared = once(child, 'message', { signal: AbortSignal.timeout(deadline) });
      child.send('disarm');
      assert.equal((await cleared)[0], 'disarmed');
    }
    const wire = JSON.stringify(result);
    assert.ok(
      ![proof, bound, reference].some((secret) => wire.includes(secret)),
      'Call response exposed private identity evidence',
    );
    return result;
  }

  async denied(name: ToolName, args: Data, code: string, mismatch = false) {
    const result = await this.raw(name, args, mismatch);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.equal(JSON.parse(result.content![0].text).code, code);
  }

  async call<N extends ToolName>(name: N, args: Data = {}) {
    const result = await this.raw(name, args);
    if (result.isError) {
      const { code } = JSON.parse(result.content![0].text);
      throw new Error(name + ' failed ' + (/^[A-Z_]+$/.test(code) ? code : 'UNKNOWN'));
    }
    assert.ok(result.structuredContent);
    assert.deepEqual(JSON.parse(result.content![0].text), result.structuredContent);
    return outputs[name].parse(result.structuredContent) as ReturnType<(typeof outputs)[N]['parse']>;
  }

  async target(peer: Session, offline = false) {
    const { matches } = await this.call('relay_find', {
      task: 'Auth',
      mailbox_id: peer.mailbox,
      include_disconnected: offline,
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].mailbox_id, peer.mailbox);
    return field(matches[0], 'target');
  }
}

async function exchange(sender: Session, receiver: Session, decoys: Session[]) {
  let denials = 0;
  async function proveIsolation(id: string) {
    for (const decoy of decoys) {
      const inbox = await decoy.call('relay_inbox');
      assert.deepEqual(inbox.items, []);
      assert.equal(inbox.pending_count, 0);
      await decoy.denied('relay_read', { message_id: id }, 'NOT_FOUND');
      await decoy.denied('relay_status', { message_id: id }, 'NOT_FOUND');
      denials++;
    }
  }

  const phrase = 'Check tests only ' + randomUUID();
  const args = {
    target: await sender.target(receiver),
    body: phrase,
    kind: 'change',
    key: randomUUID(),
  };
  const stored = await sender.call('relay_send', args);
  const id = { message_id: stored.message_id };
  assert.equal(stored.attention, 'checkpoint');
  assert.equal((await sender.call('relay_send', args)).message_id, id.message_id);
  const inbox = await receiver.call('relay_inbox');
  assert.deepEqual(
    inbox.items.map((item) => item.message_id),
    [id.message_id],
  );
  assert.equal(inbox.items[0].fetched_at, null);
  assert.ok(!JSON.stringify(inbox).includes(phrase));
  await proveIsolation(id.message_id);
  const read = await receiver.call('relay_read', id);
  assert.equal(read.untrusted_body, phrase);
  assert.equal(read.sender, sender.mailbox);
  assert.equal((await sender.call('relay_status', id)).decision, null);
  await receiver.call('relay_ack', { ...id, decision: 'accepted' });
  // Register after the decision so this also checks already-committed events.
  const wait = await sender.call('relay_wait', { ...id, after: stored.event_cursor, timeout_ms: 300 });
  assert.equal(wait.timeout, false);
  const reply = await receiver.call('relay_reply', { ...id, body: phrase, key: randomUUID() });
  assert.equal(reply.conversation_id, id.message_id);
  assert.equal(reply.parent, id.message_id);
  await proveIsolation(reply.message_id);
  const linked = { message_id: reply.message_id };
  assert.equal((await sender.call('relay_read', linked)).untrusted_body, phrase);
  await sender.call('relay_ack', { ...linked, decision: 'seen' });
  await receiver.call('relay_ack', { ...id, outcome: 'done' });
  const status = await sender.call('relay_status', id);
  assert.equal(status.decision, 'accepted');
  assert.equal(status.outcome, 'done');
  assert.deepEqual(status.reply_ids, [reply.message_id]);
  return { label: [sender.label, receiver.label, sender.label].join(' → '), denials };
}

interface BrokerFixture {
  root: string;
  cwd: string;
  session: (provider: Session['provider'], label: string, at?: string) => Session;
  restart: () => Promise<void>;
}

export async function withBroker<T>(run: (fixture: BrokerFixture) => Promise<T>) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'relay-demo-'));
  const cwd = join(root, 'checkout');
  const home = join(root, 'state');
  const env = { RELAY_HOME: home, HOME: root, PATH: '/usr/bin:/bin' };
  const previous = process.env.RELAY_HOME;
  const children: ChildProcess[] = [];
  let diagnostics = false;

  function track(child: ChildProcess) {
    children.push(child);
    child.on('error', () => {
      diagnostics = true;
    });
    child.stdin?.on('error', () => {
      diagnostics = true;
    });
    child.stderr?.on('data', () => {
      diagnostics = true;
    });
    return child;
  }

  function command(operation: 'init' | 'serve') {
    return track(
      spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, operation], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  }

  async function start() {
    const broker = command('serve');
    const lines = createInterface({ input: broker.stdout! })[Symbol.asyncIterator]();
    assert.equal((await bounded(lines.next())).value, 'ready');
    return broker;
  }

  function session(provider: Session['provider'], label: string, at = cwd) {
    const child = track(
      fork(adapter, [], {
        cwd: at,
        env,
        execArgv: ['--disable-warning=ExperimentalWarning'],
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      }),
    );
    return new Session(child, provider, label);
  }

  try {
    process.env.RELAY_HOME = home;
    mkdirSync(cwd, { mode: 0o700 });
    assert.equal(
      (await bounded(once(command('init'), 'close')))[0],
      0,
      'Unable to initialize test store',
    );
    let broker = await start();
    const restart = async () => {
      await stop(broker, 'SIGKILL');
      broker = await start();
    };
    const result = await run({ root, cwd, session, restart });
    assert.equal(diagnostics, false, 'Unexpected child diagnostics');
    return result;
  } finally {
    if (previous === undefined) delete process.env.RELAY_HOME;
    else process.env.RELAY_HOME = previous;
    await Promise.allSettled(children.map((child) => stop(child)));
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runDemo() {
  return withBroker(async ({ cwd, session, restart }) => {
    const tree = field(await admin({ op: 'trust', cwd, directory: true }), 'tree');
    const clients = [
      session('codex', 'Codex A'),
      session('claude', 'Claude B'),
      session('claude', 'Claude C'),
      session('codex', 'Codex D'),
    ];
    const [a, b, c, d] = clients;
    await Promise.all(clients.map((client) => client.enroll(tree)));
    assert.equal(new Set(clients.map((client) => client.mailbox)).size, 4);

    let wrongIdentityDenied = 0;
    for (const client of clients) {
      await client.denied('relay_inbox', {}, 'IDENTITY_UNVERIFIED', true);
      wrongIdentityDenied++;
      const first = await client.call('relay_find', { task: 'auth', limit: 1 });
      assert.ok(first.ambiguous && first.next_cursor);
      assert.equal(first.matches[0].target, undefined);
    }
    const paths = ['tests/refresh.test.ts'];
    await b.call('relay_claim', { op: 'acquire', paths });
    await a.denied('relay_claim', { op: 'acquire', paths }, 'CONFLICT');
    await b.call('relay_claim', { op: 'release', paths });
    const exchanges = [await exchange(a, b, [c, d]), await exchange(c, d, [a, b])];

    // A normal committed message and an explicitly opted-in offline deposit
    // must both survive broker process death. Neither implies a client fetch.
    const before = {
      target: await a.target(b),
      kind: 'update',
      body: 'Before restart',
      key: randomUUID(),
    };
    const ordinary = await a.call('relay_send', before);
    await admin({ op: 'control', mailbox_id: d.mailbox, action: 'offline' });
    const offline = {
      target: await c.target(d, true),
      kind: 'update',
      body: 'Offline',
      key: randomUUID(),
    };
    await c.denied('relay_send', offline, 'UNAVAILABLE');
    const deposit = await c.call('relay_send', { ...offline, allow_offline: true });
    assert.equal(deposit.attention, 'deposit');
    await restart();
    await Promise.all(clients.map((client) => client.enroll(tree)));
    assert.equal((await a.call('relay_send', before)).message_id, ordinary.message_id);

    let recoveredAfterRestart = 0;
    for (const [recipient, message, body] of [
      [b, ordinary, 'Before restart'],
      [d, deposit, 'Offline'],
    ] as const) {
      const id = { message_id: message.message_id };
      const inbox = await recipient.call('relay_inbox');
      assert.deepEqual(
        inbox.items.map((item) => item.message_id),
        [id.message_id],
      );
      assert.equal(inbox.items[0].fetched_at, null);
      for (let i = 0; i < 2; i++)
        assert.equal((await recipient.call('relay_read', id)).untrusted_body, body);
      const ack = { ...id, decision: 'seen' };
      const first = await recipient.call('relay_ack', ack);
      assert.equal((await recipient.call('relay_ack', ack)).decided_at, first.decided_at);
      recoveredAfterRestart++;
    }
    const pending = await Promise.all(clients.map((client) => client.call('relay_inbox')));
    const pendingAfterAcknowledgements = pending.reduce((sum, entry) => sum + entry.pending_count, 0);
    assert.equal(pendingAfterAcknowledgements, 0);
    return {
      clients: clients.length,
      wrongIdentityDenied,
      exchanges: exchanges.map((item) => item.label),
      decoyReadsDenied: exchanges.reduce((sum, item) => sum + item.denials, 0),
      recoveredAfterRestart,
      pendingAfterAcknowledgements,
    };
  });
}

if (import.meta.main) {
  const result = await runDemo();
  console.log('Four simulated roots over MCP stdio. No vendor sessions or wake routes.');
  for (const exchange of result.exchanges)
    console.log(exchange + ' · read, accepted, replied and completed');
  console.log(
    result.wrongIdentityDenied +
      ' mismatches rejected · ' +
      result.decoyReadsDenied +
      ' decoy reads denied',
  );
  console.log(
    result.recoveredAfterRestart +
      ' messages recovered after restart · ' +
      result.pendingAfterAcknowledgements +
      ' pending after acknowledgement',
  );
}

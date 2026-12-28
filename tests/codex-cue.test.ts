import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { inspectCue, codexCue, verifyCueOwner } from '../src/existing/codex-cue.js';

async function fixture(t: TestContext, daemon = false) {
  const cwd = mkdtempSync(join(realpathSync('/tmp'), 't-cue-'));
  const home = daemon ? cwd : realpathSync(userInfo().homedir);
  const folder = join(home, '.codex', 'app-server-control');
  if (daemon) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const socket = daemon ? join(folder, 'app-server-control.sock') : join(cwd, 'owner.sock');
  const http = createServer(),
    ws = new WebSocketServer({ server: http });
  t.after(async () => {
    for (const c of ws.clients) c.terminate();
    ws.close();
    await new Promise<void>((done) => http.close(() => done()));
    rmSync(cwd, { recursive: true, force: true });
  });
  http.listen(socket);
  await once(http, 'listening');
  chmodSync(socket, 0o600);
  const id = randomUUID();
  const target = { id, cwd, binary: process.execPath, socket, signal: new AbortController().signal };
  const root = {
    id,
    sessionId: id,
    cwd,
    ephemeral: false,
    source: 'vscode',
    modelProvider: 'openai',
    parentThreadId: null,
    attachedToThreadId: null,
    forkedFromId: null,
    turns: [],
  };
  const account = {
    account: { type: 'chatgpt' },
    userId: 'test-owner',
    workspaceRouting: {
      chatgptAccountId: 'test-group',
      backendOrigin: 'https://example.org',
      accountRoutingOverride: 'NO_CONSTRAINT',
    },
  };
  const profile = createHash('sha256').update(JSON.stringify(account)).digest('hex');
  const model = {
    mode: 'normal',
    external: false,
    source: 'vscode',
    submitted: [] as { threadId: string; input: { text: string }[] }[],
    connections: 0,
  };
  ws.on('connection', (client) => {
    model.connections++;
    let reads = 0;
    let submitted: { id: string; clientUserMessageId: string; input: unknown[] } | undefined;
    const first = randomUUID(),
      turn = randomUUID();
    let polls = 0;
    client.on('message', (b) => {
      const { method, params, id: rid } = JSON.parse(b.toString());
      const reply = (result: unknown) => client.send(JSON.stringify({ id: rid, result }));
      const mode = model.mode;
      const externallyOwned = model.external && mode !== 'taken';
      const stored = { ...root, source: model.source };
      switch (method) {
        case 'initialize':
          return reply({
            platformFamily: 'unix',
            codexHome: join(home, '.codex'),
            userAgent: 'tandem_relay/0.180.0 (Test)',
          });
        case 'initialized':
          return;
        case 'account/read':
          reads++;
          assert.equal(params.refreshToken, false);
          if (mode === 'account' || (mode === 'switch' && reads > 1) || (mode === 'lost' && reads > 2))
            return reply({ ...account, userId: 'other' });
          if (mode === 'signed-out') return reply({ account: null });
          return reply(account);
        case 'thread/loaded/list':
          if (mode === 'approval')
            return client.send(
              JSON.stringify({
                id: 7,
                method: 'item/commandExecution/requestApproval',
                params: { threadId: id },
              }),
            );
          if (mode === 'noise') return client.send('invalid vendor payload');
          if (mode === 'cancel') return;
          if (mode === 'loop') return reply({ data: [], nextCursor: 'repeat' });
          if (!params.cursor) return reply({ data: [randomUUID()], nextCursor: 'next' });
          return reply({ data: mode === 'notLoaded' || externallyOwned ? [] : [id], nextCursor: null });
        case 'thread/list':
          assert.deepEqual(params.includedThreadIds, [id]);
          assert.equal(params.currentAccountOnly, true);
          assert.equal(params.archived, false);
          assert.deepEqual(params.cwd, [cwd]);
          return reply({
            data: mode === 'hidden' ? [] : [stored],
            nextCursor: mode === 'partial' ? 'more' : null,
          });
        case 'thread/queue/list':
          if (submitted && (mode === 'changed-input' || (mode === 'deferred' && polls === 0))) {
            return reply({
              data: [mode === 'deferred' ? submitted : { ...submitted, input: [] }],
              nextCursor: null,
            });
          }
          return reply({ data: mode === 'queued' ? [{}] : [], nextCursor: null });
        case 'thread/turns/list': {
          assert.equal(params.threadId, id);
          assert.equal(params.sortDirection, 'desc');
          const prior = {
            id: first,
            rootTurnId: first,
            itemsView: 'notLoaded',
            items: [],
            status: 'completed',
            error: null,
          };
          if (!submitted) {
            assert.equal(params.itemsView, 'notLoaded');
            assert.equal(params.limit, 1);
            if (mode === 'sender-finishing' || mode === 'sender-changed') {
              if (polls++ === 0) return reply({ data: [{ ...prior, status: 'interrupted' }] });
              if (mode === 'sender-changed') return reply({ data: [{ ...prior, id: randomUUID() }] });
            }
            return reply({
              data: [{ ...prior, status: mode === 'pre-busy' ? 'inProgress' : 'completed' }],
            });
          }
          const current = { ...prior, id: turn, rootTurnId: mode === 'alternate-root' ? first : turn };
          if (params.itemsView === 'notLoaded') {
            assert.equal(params.limit, 2);
            polls++;
            if (mode === 'deferred' && polls === 1) return reply({ data: [prior] });
            if (mode === 'deferred' && polls === 2) current.status = 'inProgress';
            if (mode === 'deferred' && polls === 3) current.status = 'interrupted';
            if (mode === 'interrupted') current.status = 'interrupted';
            return reply({
              data: [current, mode === 'intervening' ? { ...prior, id: randomUUID() } : prior],
            });
          }
          assert.equal(params.itemsView, 'full');
          assert.equal(params.limit, 1);
          assert.equal(params.deferImages, true);
          const user = {
            type: 'userMessage',
            clientId: mode === 'wrong-client' ? randomUUID() : submitted.clientUserMessageId,
            content: mode === 'wrong-prompt' ? [{ type: 'text', text: 'other' }] : submitted.input,
          };
          const final = {
            type: 'agentMessage',
            phase: mode === 'commentary' ? 'commentary' : 'final_answer',
            text: 'test final',
            memoryCitation: mode === 'memory' ? {} : null,
            moderation: mode === 'moderated' ? {} : null,
          };
          const middle =
            mode === 'another-user'
              ? user
              : mode === 'tool'
                ? { type: 'commandExecution' }
                : mode === 'ambiguous'
                  ? final
                  : { type: 'reasoning' };
          return reply({
            data: [
              {
                ...current,
                id: mode === 'raced' ? randomUUID() : turn,
                itemsView: 'full',
                items: [user, middle, final],
              },
            ],
          });
        }
        case 'thread/read':
          assert.equal(params.includeTurns, false);
          assert.equal(params.threadId, id);
          if (mode === 'notification')
            client.send(
              JSON.stringify({
                method: 'thread/status/changed',
                params: { threadId: id, status: { type: 'active' } },
              }),
            );
          return reply({
            thread: {
              ...stored,
              canAcceptDirectInput: externallyOwned && mode !== 'direct' ? null : mode !== 'blocked',
              parentThreadId: mode === 'child' ? randomUUID() : null,
              cwd: mode === 'cwd' ? '/wrong' : cwd,
              status:
                mode === 'waiting'
                  ? { type: 'active', activeFlags: ['waitingOnApproval'] }
                  : mode === 'active'
                    ? { type: 'active', activeFlags: [] }
                    : { type: externallyOwned ? 'notLoaded' : 'idle' },
            },
          });
        case 'thread/queue/add':
          model.submitted.push(params);
          if (mode === 'drop') return client.terminate();
          submitted = {
            id: randomUUID(),
            clientUserMessageId: mode === 'wrong' ? randomUUID() : params.clientUserMessageId,
            input: params.input,
          };
          return reply({
            queuedSubmission: submitted,
          });
        default:
          assert.fail('Unexpected RPC method');
      }
    });
  });
  return { target, model, profile };
}

test('one pre-authorized idle root receives a fixed cue through the same socket as the ownership checks', async (t) => {
  const { target, model, profile } = await fixture(t);
  const pin = await inspectCue({ ...target, profile });
  assert.match(pin, /^[a-f0-9]{64}$/);
  assert.equal(model.submitted.length, 0);
  await codexCue({ ...target, pin, profile });
  assert.equal(model.connections, 2);
  assert.equal(model.submitted.length, 1);
  assert.equal(model.submitted[0].threadId, target.id);
  assert.equal(model.submitted[0].input.length, 1);
  assert.match(model.submitted[0].input[0].text, /tandem-relay.+receive --host codex/);
  assert.ok(!model.submitted[0].input[0].text.includes(target.id));
});

async function desktopFixture(t: TestContext) {
  const { target, model, profile } = await fixture(t, true);
  const entry = new URL('../src/existing/codex-cue.js', import.meta.url).href;
  // A disposable home gives the desktop route its expected canonical socket
  // without making any calls to the real user's daemon.
  const script = `
    import os from 'node:os';
    import {syncBuiltinESMExports} from 'node:module';
    const me=os.userInfo();
    os.userInfo=()=>({...me,homedir:process.cwd()});
    syncBuiltinESMExports();
    const {inspectCue,verifyCueOwner,codexCue,codexDesktopTurn}=await import(process.argv[1]);
    const {op,...opts}=JSON.parse(process.argv[2]);
    opts.signal=AbortSignal.timeout(6800);
    try {
      const result=await ({inspectCue,verifyCueOwner,codexCue,codexDesktopTurn})[op](opts);
      console.log(result??'ok');
    } catch (e) {console.log(e.message)}
  `;
  const request = async (op: string, extra: object = {}) => {
    const args = JSON.stringify({ ...target, desktop: true, op, profile, ...extra });
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', script, entry, args],
      { cwd: target.cwd, timeout: 14500, env: { HOME: target.cwd, PATH: '/bin:/usr/bin' } },
    );
    return stdout.trim();
  };
  return { target, model, request };
}

test('desktop route uses only the pinned managed daemon and never resumes a separate owner', async (t) => {
  const { target, model, request } = await desktopFixture(t);
  const direct = await request('inspectCue', { desktop: false });
  assert.match(direct, /^[a-f0-9]{64}$/);
  assert.equal(await request('inspectCue'), 'CODEX_CUE_UNVERIFIED');
  model.external = true;
  const pin = await request('inspectCue');
  assert.match(pin, /^[a-f0-9]{64}$/);
  assert.notEqual(pin, direct);
  assert.equal(await request('verifyCueOwner', { pin }), 'ok');
  assert.equal(await request('codexCue', { pin: direct }), 'CODEX_CUE_UNVERIFIED');
  assert.equal(await request('inspectCue', { profile: undefined }), 'CODEX_CUE_UNVERIFIED');
  assert.equal(await request('inspectCue', { socket: '/tmp/other.sock' }), 'CODEX_CUE_UNVERIFIED');
  for (const source of ['appServer', 'cli']) {
    model.source = source;
    assert.match(await request('inspectCue'), /^[a-f0-9]{64}$/);
    assert.equal(await request('codexCue', { pin }), 'CODEX_CUE_UNVERIFIED');
  }
  model.source = 'exec';
  assert.equal(await request('inspectCue'), 'CODEX_CUE_UNVERIFIED');
  model.source = 'vscode';
  for (const mode of ['taken', 'direct', 'waiting', 'hidden', 'account', 'queued', 'child', 'cwd']) {
    model.mode = mode;
    assert.match(await request('codexCue', { pin }), /^CODEX_CUE_(UNVERIFIED|BUSY|UNAVAILABLE)$/);
  }
  assert.equal(model.submitted.length, 0);
  model.mode = 'normal';
  assert.equal(await request('codexCue', { pin }), 'ok');
  assert.equal(model.submitted.length, 1);
  assert.equal(model.submitted[0].threadId, target.id);
  assert.match(model.submitted[0].input[0].text, /tandem-relay.+receive --host codex/);
  model.mode = 'drop';
  assert.equal(await request('codexCue', { pin }), 'CODEX_CUE_UNCERTAIN');
  assert.equal(model.submitted.length, 2);
});

test('automatic desktop exchanges accept only the single matching completed native turn', async (t) => {
  const { model, request } = await desktopFixture(t);
  model.external = true;
  const pin = await request('inspectCue');
  const prompt =
    'Synthetic question ' + randomUUID() + '\n' + JSON.stringify('سلام "quote" $PATH `literal` \\ 🧪');
  const invoke = (extra: object = {}) => request('codexDesktopTurn', { pin, prompt, ...extra });
  for (const extra of [
    { desktop: false },
    { prompt: '' },
    { prompt: 'a\0b' },
    { prompt: 'x'.repeat(53249) },
  ])
    assert.equal(await invoke(extra), 'CODEX_CUE_UNVERIFIED');
  model.mode = 'pre-busy';
  assert.equal(await invoke(), 'CODEX_CUE_BUSY');
  assert.equal(model.submitted.length, 0);
  model.mode = 'deferred';
  assert.equal(await invoke(), 'test final');
  assert.equal(model.submitted.length, 1);
  assert.equal(model.submitted[0].input[0].text, prompt);
});

test('a fast reply can wait for its sender to finish but never passes an intervening turn', async (t) => {
  const { model, request } = await desktopFixture(t);
  model.external = true;
  const pin = await request('inspectCue');
  const invoke = () => request('codexDesktopTurn', { pin, prompt: 'return text', returning: true });
  model.mode = 'sender-changed';
  assert.equal(await invoke(), 'CODEX_CUE_BUSY');
  assert.equal(model.submitted.length, 0);
  model.mode = 'sender-finishing';
  assert.equal(await invoke(), 'test final');
  assert.equal(model.submitted.length, 1);
});

test('interleaved, unrelated, interrupted, moderated and tool-using desktop responses never become answers', async (t) => {
  const { model, request } = await desktopFixture(t);
  model.external = true;
  const pin = await request('inspectCue');
  for (const mode of [
    'changed-input',
    'another-user',
    'tool',
    'ambiguous',
    'commentary',
    'moderated',
    'raced',
    'memory',
    'alternate-root',
    'intervening',
    'interrupted',
    'wrong-client',
    'wrong-prompt',
    'drop',
    'lost',
  ]) {
    model.mode = mode;
    const count = model.submitted.length;
    assert.equal(
      await request('codexDesktopTurn', { pin, prompt: randomUUID() }),
      'CODEX_CUE_UNCERTAIN',
      mode,
    );
    assert.equal(model.submitted.length, count + 1);
  }
});

test('pending input, hidden or child roots, invalid endpoints, and account changes cannot send a cue', async (t) => {
  const { target, model } = await fixture(t);
  const pin = await inspectCue(target);
  await assert.rejects(codexCue({ ...target, pin: '0'.repeat(64) }));
  await assert.rejects(inspectCue({ ...target, profile: 'x' }));
  const alias = join(target.cwd, 'alias.sock');
  symlinkSync(target.socket, alias);
  await assert.rejects(inspectCue({ ...target, socket: alias }));
  for (const mode of [
    'approval',
    'noise',
    'loop',
    'partial',
    'notLoaded',
    'hidden',
    'notification',
    'queued',
    'account',
    'switch',
    'signed-out',
    'blocked',
    'waiting',
    'cwd',
    'child',
  ]) {
    model.mode = mode;
    await assert.rejects(codexCue({ ...target, pin }), {
      message: /^CODEX_CUE_(UNAVAILABLE|UNVERIFIED|BUSY)$/,
    });
  }
  model.mode = 'cancel';
  await assert.rejects(codexCue({ ...target, pin, signal: AbortSignal.timeout(100) }));
  assert.equal(model.submitted.length, 0);
});

test('an interrupted or ambiguous submission never chooses another destination or retries', async (t) => {
  const { target, model } = await fixture(t);
  const pin = await inspectCue(target);
  for (const mode of ['drop', 'wrong', 'lost']) {
    model.mode = mode;
    const before = model.submitted.length;
    await assert.rejects(codexCue({ ...target, pin }), { message: 'CODEX_CUE_UNCERTAIN' });
    assert.equal(model.submitted.length, before + 1);
  }
});

test('owner verification during a running turn is read-only and denies a permission wait', async (t) => {
  const { model, target, profile } = await fixture(t);
  const pin = await inspectCue({ ...target, profile });
  const request = { ...target, pin, profile };
  await verifyCueOwner(request);
  model.mode = 'active';
  assert.equal(await inspectCue({ ...target, profile }), pin);
  await verifyCueOwner(request);
  await assert.rejects(codexCue(request), /CODEX_CUE_BUSY/);
  await assert.rejects(verifyCueOwner({ ...request, pin: 'wrong' }), /CODEX_CUE_UNVERIFIED/);
  model.mode = 'waiting';
  await assert.rejects(verifyCueOwner(request), /CODEX_CUE_BUSY/);
  assert.equal(model.submitted.length, 0);
});

test('default public daemon refuses duplicate resumes and pages through loaded ids', async (t) => {
  const { model, target } = await fixture(t, true);
  const entry = new URL('../src/existing/codex-cue.js', import.meta.url).href;
  // Replace the OS user lookup only in this disposable test process. It must
  // never attempt to enumerate sessions in the actual user profile.
  const script = `
    import os from 'node:os';
    import {syncBuiltinESMExports} from 'node:module';
    const me=os.userInfo();
    os.userInfo=()=>({...me,homedir:process.cwd()});
    syncBuiltinESMExports();
    const {isLoadedOnDaemon}=await import(process.argv[1]);
    const isLoaded=await isLoadedOnDaemon({binary:process.execPath,id:process.argv[2],cwd:process.cwd(),signal:AbortSignal.timeout(3000)});
    console.log(isLoaded);
 `;
  const request = async () =>
    (
      await promisify(execFile)(
        process.execPath,
        ['--input-type=module', '-e', script, entry, target.id],
        { cwd: target.cwd, timeout: 5000, env: { HOME: target.cwd, PATH: '/bin:/usr/bin' } },
      )
    ).stdout.trim();
  assert.equal(await request(), 'true');
  model.mode = 'notLoaded';
  assert.equal(await request(), 'false');
  assert.equal(model.connections, 2);
  assert.equal(model.submitted.length, 0);
});

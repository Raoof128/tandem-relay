import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { CLAUDE_CUE } from '../src/existing/claude-watch.js';

const hookURL = new URL('../src/existing/claude-watch.js', import.meta.url).href;
const session = randomUUID();
const cwd = realpathSync(process.cwd());
const stop = {
  hook_event_name: 'Stop',
  stop_hook_active: false,
  session_id: session,
  cwd,
  last_assistant_message: 'private-test-body',
  transcript_path: '/must/not/be/read',
};
function probe(payload: unknown, mode = 'yes', id: string | null = session) {
  const code = `
 import {watchClaude} from ${JSON.stringify(hookURL)};
 await watchClaude(async(id,cwd,signal)=>{
    if(id!==${JSON.stringify(session)} || cwd!==process.cwd()) return false;
    process.stdout.write('invoked');
    if(process.env.MODE==='error')throw new Error('callback-secret');
    if(process.env.MODE==='cancel') {
      process.kill(process.pid,'SIGTERM');
      return await new Promise(resolve=>signal.addEventListener('abort',()=>resolve(true),{once:true}));
    }
    return process.env.MODE==='yes';
 });
 `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    env: { MODE: mode, ...(id === null ? {} : { CLAUDE_CODE_SESSION_ID: id }) },
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}
test('a root Stop with an approved cue exposes only the fixed wake text', () => {
  for (const id of [session, null]) {
    assert.deepEqual(probe(stop, 'yes', id), [2, 'invoked', CLAUDE_CUE + '\n']);
  }
});
test('a missing cue, callback error or late approval cannot trigger an idle turn', () => {
  for (const mode of ['no', 'error', 'cancel']) assert.deepEqual(probe(stop, mode), [0, 'invoked', '']);
});
test('Stop following a wake re-arms but cannot itself cause a second cue', () => {
  const next = { ...stop, stop_hook_active: true };
  assert.deepEqual(probe(next, 'no'), [0, 'invoked', '']);
  assert.deepEqual(probe(next), [2, 'invoked', CLAUDE_CUE + '\n']);
});
test('malformed, oversized, child and foreign stop events are silent', () => {
  for (const payload of [
    '{',
    'x'.repeat(70000),
    { ...stop, hook_event_name: 'SubagentStop' },
    { ...stop, stop_hook_active: 'true' },
    { ...stop, stop_hook_active: undefined },
    { ...stop, session_id: 'wrong' },
    { ...stop, cwd: 'relative' },
    { ...stop, cwd: '/' },
    { ...stop, agent_type: 'child' },
    { ...stop, agent_id: 'child' },
    { ...stop, parent_tool_use_id: 'child' },
    { ...stop, teammate_name: 'other' },
  ]) {
    assert.deepEqual(probe(payload), [0, '', '']);
  }
  assert.deepEqual(probe(stop, 'yes', randomUUID()), [0, '', '']);
});
test('termination cancels the outstanding wait without waking Claude', async () => {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
 import {watchClaude} from ${JSON.stringify(hookURL)};
 await watchClaude(async(id,cwd,signal)=>{
   process.stdout.write('ready');
   return await new Promise(resolve=>signal.addEventListener('abort',()=>resolve(true),{once:true}));
 });
 `,
    ],
    { cwd, env: { CLAUDE_CODE_SESSION_ID: session }, timeout: 5000, killSignal: 'SIGKILL' },
  );
  const closed = once(child, 'close');
  let errors = '';
  child.stderr.on('data', (chunk) => {
    errors += String(chunk);
  });
  child.stdout.once('data', () => child.kill('SIGTERM'));
  child.stdin.end(JSON.stringify(stop));
  assert.deepEqual(await closed, [0, null]);
  assert.equal(errors, '');
});

// Optional native-client test. The real binary sees a disposable user skill,
// a synthetic API key, no inherited credentials and a loopback-only provider.
// A second assistant turn must arrive without a second submission from stdin.
if (process.env.TANDEM_TEST_CLAUDE_WATCH === '1') {
  test(
    'Claude Code skill wakes an already idle stream on a matching Stop hook',
    { timeout: 25000 },
    async (t) => {
      const binary = realpathSync(join(userInfo().homedir, '.local/bin/claude'));
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'td-hook-test-')));
      t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
      const dir = join(home, 'work'),
        folder = join(home, '.claude', 'skills', 'tandem-test');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const marker = join(home, 'called');
      const adapter = join(home, 'adapter.mjs');
      writeFileSync(
        adapter,
        `
 import {writeFileSync} from 'node:fs';
 import {watchClaude} from ${JSON.stringify(hookURL)};
 await watchClaude(async(id,cwd,signal)=>{
  if(id!==process.env.CLAUDE_CODE_SESSION_ID || cwd!==process.cwd()) return false;
  writeFileSync(${JSON.stringify(marker)},'called',{flag:'wx',mode:0o600});
  await new Promise(resolve=>setTimeout(resolve,800));
  return !signal.aborted;
 });
 `,
        { mode: 0o600 },
      );
      const quoted = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
      const command = 'exec ' + quoted(process.execPath) + ' ' + quoted(adapter);
      writeFileSync(
        join(folder, 'SKILL.md'),
        [
          '---',
          'name: tandem-test',
          'description: Offline test only',
          'disable-model-invocation: true',
          'hooks:',
          '  Stop:',
          '    - hooks:',
          '        - type: command',
          '          command: ' + JSON.stringify(command),
          '          asyncRewake: true',
          '          timeout: 250',
          '---',
          'TANDEM_INSTRUCTION_MARKER',
          '',
        ].join('\n'),
        { mode: 0o600 },
      );
      const observed: string[] = [];
      let calls = 0;
      const prefix = '/' + randomUUID();
      const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
        try {
          if (req.method !== 'POST' || req.url?.split('?')[0] !== prefix + '/v1/messages')
            return res.writeHead(404).end();
          let raw = '';
          req.setEncoding('utf8');
          for await (const part of req) {
            raw += part;
            if (raw.length > 1048576) return res.writeHead(413).end();
          }
          const body = JSON.parse(raw);
          const messages = JSON.stringify(body.messages);
          if (!messages.includes('TANDEM_INSTRUCTION_MARKER') || ++calls > 2)
            return res.writeHead(400).end();
          observed.push(messages.includes(CLAUDE_CUE) ? 'cue' : 'prompt');
          const events = [
            {
              type: 'message_start',
              message: {
                id: 'msg_' + calls,
                type: 'message',
                role: 'assistant',
                model: body.model,
                content: [],
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'loopback-ok' },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
          ];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          return res.end(
            events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
          );
        } catch {
          return res.writeHead(400).end();
        }
      });
      t.after(() => {
        server.close();
        server.closeAllConnections();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const env = {
        HOME: home,
        TMPDIR: home,
        PATH: '/usr/bin:/bin',
        LANG: 'C',
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port + prefix,
        ANTHROPIC_API_KEY: 'offline-only',
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: '127.0.0.1',
      };
      const child = spawn(
        binary,
        [
          '-p',
          '--setting-sources',
          'user',
          '--strict-mcp-config',
          '--tools',
          '',
          '--no-session-persistence',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-hook-events',
          '--input-format',
          'stream-json',
        ],
        { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000, killSignal: 'SIGKILL' },
      );
      const closed = once(child, 'close');
      let results = 0;
      child.stdin.once('error', () => child.kill('SIGKILL'));
      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const event = JSON.parse(line);
          if (event.type === 'result' && event.subtype === 'success') {
            observed.push('done');
            if (++results === 2) child.stdin.end();
          }
          if (
            event.type === 'system' &&
            event.subtype === 'hook_response' &&
            event.hook_event === 'Stop' &&
            event.exit_code === 2
          )
            observed.push('wake');
        } catch {
          child.kill('SIGKILL');
        }
      });
      child.stdin.write(
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: '/tandem-test' },
          parent_tool_use_id: null,
          session_id: randomUUID(),
        }) + '\n',
      );
      assert.deepEqual(await closed, [0, null]);
      assert.ok(existsSync(marker));
      assert.deepEqual(observed, ['prompt', 'done', 'wake', 'cue', 'done']);
    },
  );
}

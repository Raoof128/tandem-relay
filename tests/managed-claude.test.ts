import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runClaude } from '../src/managed/claude.js';

// A local stand-in captures only test data. No vendor executable or credentials are involved.
function fixture(t: TestContext, condition = '') {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'tandem-claude-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binary = join(cwd, 'fake-claude');
  const configPath = join(cwd, 'servers.json');
  const hookPath = join(cwd, 'hooks.json');
  const mcpServers = { tandem: { command: process.execPath, args: [join(cwd, 'adapter.js')] } };
  writeFileSync(configPath, JSON.stringify({ mcpServers }), { mode: 0o600 });
  const check = { type: 'command', command: 'exec /usr/bin/true', timeout: 8 };
  const hooks = { PreToolUse: [{ matcher: '^mcp__tandem__relay_', hooks: [check] }] };
  writeFileSync(hookPath, JSON.stringify({ hooks }), { mode: 0o600 });
  writeFileSync(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const get = name => args[args.indexOf(name)+1];
const session_id = get('--session-id');
const instructions = get('--system-prompt-file');
const send = obj => console.log(JSON.stringify({session_id, ...obj}));
const tools = get('--allowedTools').split(',');
const init = {type:'system',subtype:'init',tools,apiKeySource:'none',cwd:process.cwd(),claude_code_version:'2.1.358',permissionMode:'default',
  plugins:[{path:'builtin'}],mcp_servers:[{name:'tandem',status:'connected',source:'dynamic'}]};
const result = { type:'result',subtype:'success',is_error:false,permission_denials:[],result:'never-copy-this' };
const input = fs.readFileSync(0,'utf8');
fs.writeFileSync('trace', JSON.stringify({args,pid:process.pid,input,instructions,system:fs.readFileSync(instructions,'utf8'),env:Object.keys(process.env)}));
console.error('private diagnostic must not leak');
${condition}
send(init);
send({type:'assistant',parent_tool_use_id:null,message:{content:[{type:'text',text:'private output'}]}});
send(result);
`,
    { mode: 0o700 },
  );
  return {
    cwd,
    binary,
    configPath,
    hookPath,
    sessionId: randomUUID(),
    tools: ['relay_presence', 'relay_find'],
    instructions: 'private operating instructions',
    prompt: 'private test question',
  };
}

test('Claude uses exactly one new restrictive root, only requested Tandem tools, stdin and a private prompt file', async (t) => {
  const o = fixture(t);
  let pid = 0;
  let ready = false;
  await runClaude({
    ...o,
    onReady: () => {
      assert.ok(pid > 0);
      ready = true;
    },
    onSpawn: (n) => {
      pid = n;
    },
  });
  const trace = JSON.parse(readFileSync(join(o.cwd, 'trace'), 'utf8'));
  assert.equal(pid, trace.pid);
  assert.equal(ready, true);
  assert.equal(trace.input.trim(), o.prompt);
  assert.equal(trace.system, o.instructions);
  assert.equal(existsSync(trace.instructions), false);
  const args: string[] = trace.args;
  for (const flag of [
    '--restricted',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--verbose',
  ])
    assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(
    args[args.indexOf('--allowedTools') + 1],
    'mcp__tandem__relay_presence,mcp__tandem__relay_find',
  );
  assert.ok(args[args.indexOf('--disallowedTools') + 1].split(',').includes('mcp__tandem__relay_send'));
  assert.ok(!args.includes(o.prompt) && !args.includes(o.instructions));
  assert.ok(!args.some((x) => /resume|continue|skip-permissions|bypassPermissions/.test(x)));
  assert.ok(
    !trace.env.some((e: string) =>
      /^(ANTHROPIC|NODE_OPTIONS|CLAUDE_CONFIG|CLAUDE_CODE_OAUTH|RELAY_HOME)/.test(e),
    ),
  );
  await assert.rejects(runClaude(o), /IDENTITY_UNVERIFIED/);
});

test('Claude rejects wildcard tool grants, non-private files, reused IDs and extra MCP servers before launch', async (t) => {
  const o = fixture(t);
  for (const tools of [['mcp__tandem__*'], ['Bash'], ['relay_inbox,Read'], []])
    await assert.rejects(runClaude({ ...o, tools }), /INVALID_ARGUMENT/);
  await assert.rejects(runClaude({ ...o, sessionId: '--resume' }));
  chmodSync(o.hookPath, 0o644);
  await assert.rejects(runClaude(o));
  chmodSync(o.hookPath, 0o600);
  writeFileSync(o.configPath, JSON.stringify({ mcpServers: { tandem: {}, extra: {} } }));
  await assert.rejects(runClaude({ ...o, sessionId: randomUUID() }));
  assert.equal(existsSync(join(o.cwd, 'trace')), false);
});

test('Claude rejects wrong ownership, unapproved tools and incomplete sessions without returning private diagnostics', async (t) => {
  for (const condition of [
    "init.session_id='wrong'",
    "init.cwd='/wrong'",
    "init.apiKeySource='ANTHROPIC_API_KEY'",
    "init.mcp_servers[0].source='user'",
    "init.tools.push('Agent')",
    "init.plugins.push({path:'/other'})",
    "init.claude_code_version='2.0.0'",
    "send(init);send({type:'assistant',parent_tool_use_id:'child'});process.exit(0)",
    'send(init);process.exit(0)',
    'result.is_error=true',
    'result.permission_denials=[{}]',
    "console.log('unknown private output')",
    "console.log('x'.repeat(1100000))",
  ]) {
    const options = fixture(t, condition);
    await assert.rejects(runClaude(options), (error: Error) => /^[A-Z_]+$/.test(error.message));
  }
});
test('Claude supports abort before and during execution', async (t) => {
  const o = fixture(t, 'setInterval(()=>{},1000);');
  const abort = new AbortController();
  await assert.rejects(runClaude({ ...o, signal: AbortSignal.abort() }), /CANCELLED/);
  const other = fixture(t, 'setInterval(()=>{},1000);');
  await assert.rejects(
    runClaude({ ...other, signal: abort.signal, onSpawn: () => abort.abort() }),
    /CANCELLED/,
  );
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claudeActive, claudeOwner, claudeSeed, claudeTurn } from '../src/existing/claude.js';

// A private CLI double implements only the documented inventory and synthetic
// one-turn events. It never reads a host account or starts a provider process.
function fixture(t: TestContext, mode = 'ok') {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'tandem-resume-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binary = join(cwd, 'fake-claude');
  const id = randomUUID();
  writeFileSync(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
const mode = ${JSON.stringify(mode)};
const id = ${JSON.stringify(id)};
const args = process.argv.slice(2);
const send = obj => console.log(JSON.stringify(obj));
if (args.includes('agents')) {
  if (args.join(' ') !== '--safe-mode --restricted agents --json') process.exit(1);
  const initialized = fs.existsSync('pid');
  const record = { cwd: process.cwd(), kind:'interactive', startedAt: Date.now(), sessionId:id,
    status:'idle',pid:initialized?Number(fs.readFileSync('pid','utf8')):977 };
  if(mode==='bad-list') send([{secret:'sensitive'}]);
  else if(mode==='ambiguous') send([{...record, sessionId:undefined}]);
  else if(mode==='blocked') send([{...record, kind:'background', state:'blocked',pid:undefined,status:undefined}]);
  else if(mode==='busy') send([{...record, status:'busy'}]);
  else if(mode==='idle') send([record]);
  else if(mode==='duplicate') send([record,{...record,pid:record.pid+1}]);
  else if(mode==='owner-waiting') send([{...record,status:'waiting'}]);
  else if(mode==='moved') send([{...record,cwd:'/somewhere-else'}]);
  else if(!initialized)send([]);
  else if(mode==='competing')send([record,{...record,pid:record.pid+1}]);
  else if(mode==='booting'&&!fs.existsSync('starting')){fs.writeFileSync('starting','1');send([{...record,status:'busy'}])}
  else if(mode==='waiting')send([{...record,status:'waiting'}]);
  else send([record]);
  process.exit(0);
}
fs.writeFileSync('pid',String(process.pid));
const input=JSON.parse(fs.readFileSync(0,'utf8'));
fs.writeFileSync('trace',JSON.stringify({input,args,env:Object.keys(process.env)}));
const emit=obj=>send({session_id:id,...obj});
const uid=input.uuid;
const lifecycle=state=>emit({type:'command_lifecycle',state,command_uuid:uid});
const match={user_message_uuid:uid,user_message_uuids:[uid]};
const init={type:'system',subtype:'init',cwd:process.cwd(),tools:[],skills:[],mcp_servers:[],
  slash_commands:[],plugins:[{path:'builtin'}],apiKeySource:'none',claude_code_version:'2.1.358',permissionMode:'default'};
if(mode==='tools')init.tools.push('Bash');
if(mode==='fork')init.session_id='another';
if(mode==='profile')init.apiKeySource='ANTHROPIC_API_KEY';
const body=mode==='secret'?'Bearer sensitive':'safe response';
lifecycle('queued');
lifecycle('started');
emit(init);
const msg={type:'assistant',...match,parent_tool_use_id:null,message:{role:'assistant',content:[{type:'text',text:body}]}};
if(mode==='agent')msg.agent_id='other';
if(mode==='tool')msg.message.content.push({type:'tool_use'});
if(mode==='extra')msg.user_message_uuids.push('other');
if(mode.startsWith('split')) {
  msg.request_id='req_123';
  msg.message.id='msg_456';
  if(mode!=='split-unanchored')emit({...msg,message:{...msg.message,content:[{type:'thinking'}]}});
  delete msg.user_message_uuid;
  delete msg.user_message_uuids;
  if(mode==='split-request')msg.request_id='req_other';
  if(mode==='split-message')msg.message.id='msg_other';
  if(mode==='split-partial')msg.user_message_uuid=uid;
  if(mode==='split-null')msg.user_message_uuids=null;
}
emit(msg);
const result={type:'result',...match,num_turns:1,terminal_reason:'completed',stop_reason:'end_turn',
  subtype:'success',origin:{kind:'unclassified'},is_error:false,subagent_stats:{spawned:0},permission_denials:[],result:body};
if(mode==='mismatch')result.result='sensitive result';
if(mode==='human')result.origin.kind='human';
if(mode==='stale')result.user_message_uuid='older';
if(mode==='split-result') {
  delete result.user_message_uuid;
  delete result.user_message_uuids;
}
if(mode==='malformed')console.log('sensitive output');
emit(result);
if(mode!=='incomplete')lifecycle('completed');
if(mode==='failed')process.exitCode=1;
console.error('sensitive diagnostic');
`,
    { mode: 0o700 },
  );
  return { binary, cwd, id, signal: new AbortController().signal, prompt: 'Test-only relay question' };
}

test('Claude resumes the exact saved UUID with one synthetic text request and no tools', async (t) => {
  const options = fixture(t);
  assert.equal(await claudeTurn(options), 'safe response');
  const { input, args, env } = JSON.parse(readFileSync(join(options.cwd, 'trace'), 'utf8'));
  for (const flag of [
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-chrome',
    '--resume',
  ])
    assert.ok(args.includes(flag));
  for (const flag of [
    '--continue',
    '--fork-session',
    '--session-id',
    '--no-session-persistence',
    '--bg',
    '--name',
    '--dangerously-skip-permissions',
  ])
    assert.ok(!args.includes(flag));
  assert.equal(args[args.indexOf('--resume') + 1], options.id);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--max-turns') + 1], '1');
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.ok(!JSON.stringify(args).includes(options.prompt));
  for (const variable of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'RELAY_HOME',
    'CLAUDE_CODE_SESSION_ID',
  ])
    assert.ok(!env.includes(variable));
  assert.equal(input.session_id, options.id);
  assert.equal(input.message.content, options.prompt);
  assert.equal(input.isSynthetic, true);
  assert.equal(input.client_composed, true);
  assert.equal(input.origin, undefined);
});

test('Claude acceptance seed has an explicit name and UUID and is never an implicit fallback', async (t) => {
  const options = fixture(t);
  assert.equal(await claudeSeed(options), 'safe response');
  const { args } = JSON.parse(readFileSync(join(options.cwd, 'trace'), 'utf8'));
  assert.equal(args[args.indexOf('--session-id') + 1], options.id);
  assert.equal(args[args.indexOf('--name') + 1], 'Tandem Relay verification');
  assert.ok(!args.includes('--resume'));
});
test('Claude declines busy, blocked and indeterminate sessions before writing stdin', async (t) => {
  for (const mode of ['busy', 'ambiguous', 'blocked', 'competing', 'waiting', 'bad-list']) {
    const options = fixture(t, mode);
    if (['busy', 'ambiguous', 'blocked'].includes(mode)) {
      assert.equal(await claudeActive(options.binary, options.cwd, options.id, options.signal), true);
    }
    await assert.rejects(
      claudeTurn(options),
      /SESSION_BUSY|CLAUDE_OWNER_STATE|CLAUDE_INVENTORY_INVALID/,
    );
    assert.ok(!existsSync(join(options.cwd, 'trace')));
  }
});
test('Claude accepts a split response only when both provider IDs tie it to the same input', async (t) => {
  assert.equal(await claudeTurn(fixture(t, 'split')), 'safe response');
  for (const variant of ['request', 'message', 'partial', 'null', 'unanchored', 'result']) {
    await assert.rejects(claudeTurn(fixture(t, 'split-' + variant)), /CLAUDE_CORRELATION/);
  }
});
test('Claude declines unexpected authority, uncorrelated replies and ambiguous completion', async (t) => {
  for (const mode of [
    'tools',
    'fork',
    'profile',
    'agent',
    'tool',
    'extra',
    'stale',
    'secret',
    'mismatch',
    'human',
    'incomplete',
    'malformed',
    'failed',
  ]) {
    const options = fixture(t, mode);
    await assert.rejects(claudeTurn(options), { message: /^CLAUDE_[A-Z_]+$/ });
  }
});
test('Claude rejects cancellation, concurrent resumes, non-UUIDs and invalid input', async (t) => {
  const options = fixture(t);
  await assert.rejects(claudeTurn({ ...options, id: 'latest' }), /CLAUDE_INVALID_ID/);
  await assert.rejects(claudeTurn({ ...options, prompt: 'a\u0000b' }), /INVALID_ARGUMENT/);
  await assert.rejects(claudeTurn({ ...options, signal: AbortSignal.abort() }), /CANCELLED/);
  const signal = new AbortController();
  const first = claudeTurn({ ...options, signal: signal.signal });
  await assert.rejects(claudeTurn(options), /SESSION_BUSY/);
  signal.abort();
  await assert.rejects(first, /CANCELLED/);
  assert.ok(!existsSync(join(options.cwd, 'trace')));
});

test('watcher requires one live, non-waiting Claude owner matching the enrolled root and PID', async (t) => {
  for (const mode of ['idle', 'busy']) {
    const { binary, cwd, id, signal } = fixture(t, mode);
    await claudeOwner(binary, cwd, id, signal, 977);
    await claudeOwner(binary, cwd, id, signal);
    await assert.rejects(claudeOwner(binary, cwd, id, signal, 978), /CLAUDE_OWNER_PID/);
  }
  for (const [mode, reason] of [
    ['duplicate', 'DUPLICATE'],
    ['blocked', 'KIND'],
    ['owner-waiting', 'STATE'],
    ['moved', 'CWD'],
    ['ok', 'MISSING'],
  ] as const) {
    const { binary, cwd, id, signal } = fixture(t, mode);
    await assert.rejects(claudeOwner(binary, cwd, id, signal, 977), {
      message: 'CLAUDE_OWNER_' + reason,
    });
  }
});

test('Claude waits for its own startup to settle before sending a saved-session prompt', async (t) => {
  const opts = fixture(t, 'booting');
  assert.equal(await claudeTurn(opts), 'safe response');
  assert.ok(existsSync(join(opts.cwd, 'starting')));
});

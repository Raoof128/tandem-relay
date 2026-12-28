import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { test, before, after, type TestContext } from 'node:test';

// Load the daemon guard in an empty OS profile too. Even an offline test must
// never contact the user's daemon or enumerate any real conversations.
const home = realpathSync(mkdtempSync(join(os.tmpdir(), 'tandem-existing-fake-')));
const saved = os.userInfo;
let api: typeof import('../src/existing/codex.js');
before(async () => {
  const account = saved();
  os.userInfo = (() => ({ ...account, homedir: home })) as typeof os.userInfo;
  syncBuiltinESMExports();
  api = await import('../src/existing/codex.js');
});
after(() => {
  os.userInfo = saved;
  syncBuiltinESMExports();
  rmSync(home, { recursive: true, force: true });
});

function fake(t: TestContext) {
  const cwd = mkdtempSync(join(home, 'work-'));
  const control = join(cwd, 'mode');
  const id = randomUUID();
  const binary = join(cwd, 'fixture.cjs');
  const mode = (s: string) => writeFileSync(control, s);
  mode('pass');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    binary,
    `#!${process.execPath}
const {createInterface}=require('node:readline')
const {readFileSync,appendFileSync}=require('node:fs')
const {randomUUID}=require('node:crypto')
const mode=readFileSync('mode','utf8')
const threadId=${JSON.stringify(id)}, prior=randomUUID(), turnId=randomUUID()
const cwd=process.cwd()
const args=process.argv
if(!args.includes('agents.max_depth=0')||!args.includes('shell_tool')||!args.includes('plugins')||
  args.some(s=>s.includes('question'))||process.env.RELAY_HOME||process.env.OPENAI_API_KEY)process.exit(2)
const thread={id:threadId,sessionId:threadId,cwd,modelProvider:'openai',ephemeral:false,source:'cli',canAcceptDirectInput:true,
 parentThreadId:null,forkedFromId:null,attachedToThreadId:null,status:{type:'idle'},turns:[]}
let done=false, latest=0
const say=x=>console.log(JSON.stringify(x))
const log=x=>appendFileSync('log',x+'\\n')
const emit=(method,params)=>say({method,params:{threadId,...params}})
createInterface({input:process.stdin}).on('line',s=>{
 const {method,id,params:p}=JSON.parse(s)
 const ok=result=>say({id,result})
 log(method)
 if(method==='initialize')ok({platformFamily:'unix',codexHome:process.env.CODEX_HOME,userAgent:'test/0.180.0 (fixture)'})
 else if(method==='initialized')return
 else if(method==='account/read')ok({account:{type:'chatgpt'},userId:done&&mode==='changed'?'different':'fixture',workspaceRouting:{chatgptAccountId:'fixture',backendOrigin:'https://example.org',accountRoutingOverride:'NO_CONSTRAINT'}})
 else if(method==='config/read')ok({config:{mcp_servers:{[mode==='unsafe'?'a.b':'fixture']:{enabled:mode==='sticky'||!args.includes('mcp_servers.fixture.enabled=false')}}}})
 else if(method==='thread/list'){
  if(!p.currentAccountOnly||p.archived!==false||p.cwd!==cwd||!p.useStateDbOnly||!p.modelProviders.includes('openai')||p.includedThreadIds&&p.includedThreadIds[0]!==threadId)process.exit(3)
  const row={...thread,status:{type:'notLoaded'}}
  ok({nextCursor:null,data:mode==='missing'?[]:mode==='child'?[{...row,parentThreadId:randomUUID()}]:[row]})
 }else if(method==='thread/turns/list'){
  if(p.itemsView!=='notLoaded'||p.threadId!==threadId||p.limit!==1)process.exit(4)
  latest++;
  ok({data:[{id:done?turnId:mode==='race'&&latest>1?randomUUID():prior,status:mode==='busy'?'inProgress':'completed'}]})
 }else if(method==='thread/start'||method==='thread/resume'){
  if(method==='thread/resume'&&(p.threadId!==threadId||!p.excludeTurns||p.history||p.path))process.exit(5)
  if(method==='thread/start'&&(p.ephemeral!==false||p.cwd!==cwd))process.exit(6)
  ok({thread,cwd,modelProvider:'openai',activePermissionProfile:mode==='named'?{id:':workspace',extends:null}:null,sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'on-request'})
 }else if(method==='thread/read')ok({thread})
 else if(method==='thread/queue/list')ok({data:mode==='queued'?[{}]:[],nextCursor:null})
 else if(method==='thread/loaded/list')ok({data:[threadId],nextCursor:null})
 else if(method==='thread/settings/update'){
  if(p.approvalPolicy!=='on-request')process.exit(7)
  if(mode==='named'&&(p.permissions!==':workspace'||'sandboxPolicy' in p)) process.exit(10)
  ok({})
 }else if(method==='turn/start'){
  if(p.threadId!==threadId||p.environments.length!==0||p.sandboxPolicy.networkAccess!==false||p.sandboxPolicy.type!=='readOnly'||p.approvalPolicy!=='untrusted')process.exit(8)
  if(p.toolOutput&&(p.input.length||p.toolOutput.kind!=='automation'||p.toolOutput.retain!==true))process.exit(9)
  ok({turn:{id:turnId,status:'inProgress'}})
  emit('turn/started',{turn:{id:turnId,status:'inProgress'}})
  const item=p.toolOutput?{type:'functionCallOutput',...p.toolOutput}:{type:'userMessage',content:p.input}
  if(mode==='altered')item.output='wrong'
  emit('item/completed',{turnId,item})
  if(mode==='request')return say({id:34,method:'item/commandExecution/requestApproval',params:{}})
  if(mode==='tool')emit('item/started',{turnId,item:{type:'mcpToolCall'}})
  emit('item/completed',{turnId:mode==='mismatch'?randomUUID():turnId,item:{type:'agentMessage',delivery:mode==='async'?'async':null,text:'bounded answer'}})
  done=true
  emit('turn/completed',{turn:{id:turnId,status:'completed',error:null}})
 }else process.exit(12)
})
`,
    { mode: 0o700 },
  );
  return {
    mode,
    options: { binary, cwd, signal: new AbortController().signal },
    id,
    log: () => readFileSync(join(cwd, 'log'), 'utf8'),
  };
}

test('existing Codex seeds a saved thread and resumes only its exact ID with a restricted automation turn', async (t) => {
  const { options, id, log, mode } = fake(t);
  const { profile, ids } = await api.codexInspect(options);
  assert.deepEqual(ids, [id]);
  const opts = { ...options, profile, prompt: 'Synthetic question' };
  assert.deepEqual(await api.codexSeed(opts), { id, answer: 'bounded answer' });
  assert.equal(await api.codexTurn({ ...opts, id }), 'bounded answer');
  assert.equal(log().match(/thread\/start/g)?.length, 1);
  assert.equal(log().match(/thread\/resume/g)?.length, 1);
  assert.equal(log().match(/thread\/settings\/update/g)?.length, 1);
  mode('named');
  assert.equal(await api.codexTurn({ ...opts, id }), 'bounded answer');
});
test('existing Codex never resumes a missing or child root, wrong owner, live turn or uncontained MCP', async (t) => {
  const { mode, options, id, log } = fake(t);
  const { profile } = await api.codexInspect(options);
  const opts = { ...options, id, prompt: 'Synthetic question', profile };
  await assert.rejects(api.codexTurn({ ...opts, profile: 'other' }), /CODEX_IDENTITY_UNVERIFIED/);
  for (const condition of ['missing', 'child', 'unsafe', 'sticky', 'busy']) {
    mode(condition);
    await assert.rejects(api.codexTurn(opts), /CODEX_/);
  }
  assert.doesNotMatch(log(), /thread\/resume|thread\/start|turn\/start/);
  mode('queued');
  await assert.rejects(api.codexTurn(opts), /CODEX_BUSY/);
  mode('race');
  await assert.rejects(api.codexTurn(opts), /CODEX_BUSY/);
  assert.doesNotMatch(log(), /turn\/start/);
});
test('existing Codex rejects tool attempts, concurrent updates, wrong turns and forged automation records', async (t) => {
  const { mode, options, id } = fake(t);
  const { profile } = await api.codexInspect(options);
  for (const condition of ['request', 'tool', 'altered', 'mismatch', 'async', 'changed']) {
    mode(condition);
    await assert.rejects(
      api.codexTurn({ ...options, id, profile, prompt: 'question' }),
      /CODEX_(?:TURN_REFUSED|REQUEST_REFUSED|IDENTITY_UNVERIFIED)/,
    );
  }
  await assert.rejects(
    api.codexTurn({ ...options, id, profile, prompt: 'question', signal: AbortSignal.abort() }),
    /CANCELLED/,
  );
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startCodex } from '../src/managed/codex.js';

// A disposable protocol double. It never runs a provider or reads any local credentials.
function fixture(t: TestContext, mode = 'good') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-codex-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  mkdirSync(cwd, { mode: 0o700 });
  const binary = join(dir, 'app-server');
  writeFileSync(
    binary,
    `#!${process.execPath}
const {createInterface}=require('node:readline')
const {randomUUID}=require('node:crypto')
const mode=${JSON.stringify(mode)}
const threadId=randomUUID()
const thread={id:threadId,cwd:process.cwd(),source:'vscode',originator:'bridge',ephemeral:true,parentThreadId:mode==='child'?'parent':null,forkedFromId:null,sessionId:threadId,modelProvider:'openai',environments:[],turns:[],status:{type:'idle'}}
const say=(message)=>process.stdout.write(JSON.stringify(message)+'\\n')
let turnId,callId,number=0,accountReads=0,activeChecks=0,profile='sim-user',lastRequest
const call=()=>{
  const params={callId,threadId,turnId,namespace:null,tool:mode==='unknown'?'shell':'relay_inbox',arguments:{}}
  say({method:'item/started',params:{threadId,turnId,item:{type:'dynamicToolCall',status:'inProgress',id:callId,tool:params.tool,namespace:null,arguments:{}}}})
  if(mode==='wrongThread') params.threadId='wrong'
  if(mode==='wrongTurn') params.turnId='wrong'
  if(mode==='changed') profile='unexpected'
  lastRequest={id:0,method:mode==='approval'?'item/commandExecution/requestApproval':'item/tool/call',params}
  say(lastRequest)
  if(mode==='duplicate') say(lastRequest)
}
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params,result}=JSON.parse(line);
 const ok=result=>say({id,result})
 if(method==='initialize'){
    if(!params.capabilities.experimentalApi||process.env.OPENAI_API_KEY||process.env.RELAY_HOME)process.exit(1)
    ok({userAgent:'sim',codexHome:process.env.HOME+'/.codex',platformFamily:'unix',platformOs:process.platform==='darwin'?'macos':'linux'})
 }else if(method==='initialized')return
 else if(method==='account/read'){
   if(params.refreshToken!==false)process.exit(2)
   accountReads++;
   if(mode==='after'&&turnId&&++activeChecks>=2)profile='other';
   if(mode==='initialChange'&&accountReads>1)profile='different';
   const routing={backendOrigin:'https://example.org',accountRoutingOverride:'NO_CONSTRAINT',chatgptAccountId:mode==='routeChange'&&turnId?'other':'example'};
   const pending=['delay','initialChange'].includes(mode)&&accountReads===1;
   ok({account:{type:mode==='noLogin'?'apiKey':'chatgpt'},userId:profile,workspaceRouting:pending?null:routing,requiresOpenaiAuth:true})
 }else if(method==='thread/start'){
   if(params.isolatedDynamicTools!==true||params.sandbox!=='read-only'||!params.ephemeral||params.environments?.length!==0||params.dynamicTools.length!==1||params.dynamicTools[0].type!=='function')process.exit(3)
   if(mode==='error')say({id,error:{message:'private-agent-secret'}})
   else ok({thread,isolatedDynamicTools:mode!=='unisolated',cwd:process.cwd(),modelProvider:'openai',sandbox:{type:'readOnly',networkAccess:false}})
 }else if(method==='thread/loaded/list')ok({data:mode==='notLoaded'?[]:[threadId],nextCursor:null})
 else if(method==='thread/read'){
   if(params.includeTurns!==false)process.exit(4)
   ok({thread})
 }else if(method==='turn/start'){
   turnId=randomUUID();callId=randomUUID();number++;
   thread.status={type:'active',activeFlags:mode==='waiting'?['waitingOnApproval']:[]}
   ok({turn:{id:turnId,status:'inProgress'}})
   say({method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress'}}})
   call()
 }else if(!method&&id===0){
   if(!result.success||JSON.parse(result.contentItems[0].text).number!==number)process.exit(5)
   say({method:'item/completed',params:{threadId,turnId,item:{type:'dynamicToolCall',id:callId,tool:'relay_inbox',status:'completed',success:true}}})
   thread.status={type:'idle'}
   say({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',error:null}}})
 }else process.exit(6)
})
`,
    { mode: 0o700 },
  );
  const calls: string[] = [];
  const opts = {
    cwd,
    binary,
    instructions: 'Fixture only.',
    tools: [
      {
        name: 'relay_inbox',
        description: 'Only tool',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ],
    async call(name: string, args: unknown, signal: AbortSignal) {
      assert.deepEqual(args, {});
      assert.equal(signal.aborted, false);
      calls.push(name);
      if (mode === 'throw') throw new Error('private-agent-secret');
      return { number: calls.length };
    },
  };
  return { opts, calls };
}
test('isolated managed Codex validates a private root for each turn and returns the tool result', async (t) => {
  const { opts, calls } = fixture(t);
  const client = await startCodex(opts);
  try {
    await client.turn('Read inbox');
    await client.turn('Read again');
    assert.deepEqual(calls, ['relay_inbox', 'relay_inbox']);
  } finally {
    await client.close();
  }
  await assert.rejects(client.turn('expired'));
});
test('missing isolation, unverified login, child, unloaded root and raw host errors stop at startup', async (t) => {
  for (const mode of ['unisolated', 'noLogin', 'child', 'notLoaded', 'error']) {
    const { opts, calls } = fixture(t, mode);
    await assert.rejects(startCodex(opts), { message: /^CODEX_[A-Z_]+$/ });
    assert.deepEqual(calls, []);
  }
});
test('a mismatched root, profile, approval, replay or unexpected tool cannot make a broker call', async (t) => {
  for (const mode of [
    'wrongThread',
    'wrongTurn',
    'changed',
    'routeChange',
    'approval',
    'unknown',
    'waiting',
    'duplicate',
  ]) {
    const { opts, calls } = fixture(t, mode);
    const client = await startCodex(opts);
    try {
      await assert.rejects(client.turn('Read'), { message: /^CODEX_[A-Z_]+$/ });
      assert.deepEqual(calls, []);
    } finally {
      await client.close();
    }
  }
});
test('managed Codex never leaks callback diagnostics or publishes a result after account change', async (t) => {
  for (const mode of ['throw', 'after']) {
    const { opts, calls } = fixture(t, mode);
    const client = await startCodex(opts);
    try {
      await assert.rejects(client.turn('Read'), { message: /^CODEX_[A-Z_]+$/ });
      assert.deepEqual(calls, ['relay_inbox']);
    } finally {
      await client.close();
    }
  }
});

test('Codex waits for a resolved workspace before starting and rejects a different login', async (t) => {
  const { opts } = fixture(t, 'delay');
  const client = await startCodex(opts);
  try {
    await client.turn('read');
  } finally {
    await client.close();
  }
  const changed = fixture(t, 'initialChange');
  await assert.rejects(startCodex(changed.opts), /CODEX_PROFILE_CHANGED/);
  assert.deepEqual(changed.calls, []);
});

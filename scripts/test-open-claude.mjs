// Explicit live probe only. It sends one synthetic skill invocation to a new
// tool-free Claude session. A successful run consumes two model turns.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const result = {
  stage: 'preflight',
  submitted: 0,
  idle: false,
  hook: false,
  rewoken: false,
  verified: false,
};
function requireThat(ok) {
  if (!ok) throw new Error();
}
const watcher = new URL('../dist/src/existing/claude-watch.js', import.meta.url);
const shellArg = (p) => "'" + p.replaceAll("'", "'\\''") + "'";
const write = (path, body) => writeFileSync(path, body, { flag: 'wx', mode: 0o600 });

function fixture(root, cwd, id, name) {
  const adapter = join(root, 'test-hook.mjs');
  const idle = join(root, 'idle');
  const delivered = join(root, 'delivered');
  const dir = join(cwd, '.claude', 'skills', name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The controller publishes the one-use readiness marker only after a clean
  // result on the original stream. No live Tandem mailbox is opened here.
  write(
    adapter,
    `import {existsSync,readFileSync,writeFileSync} from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    import {watchClaude} from ${JSON.stringify(watcher.href)};
    await watchClaude(async (session,dir,signal)=>{
      if (dir!==${JSON.stringify(cwd)} || session!==${JSON.stringify(id)} ||
        session!==process.env.CLAUDE_CODE_SESSION_ID) return false;
      const ready=${JSON.stringify(idle)};
      const sent=${JSON.stringify(delivered)};
      if(existsSync(sent))return false;
      for(let n=0;n<150&&!existsSync(ready);n++) await delay(100,undefined,{signal});
      if(readFileSync(ready,'utf8')!==String(process.ppid))return false;
      await delay(750,undefined,{signal});
      if(signal.aborted||!existsSync(ready))return false;
      writeFileSync(sent,'one',{flag:'wx',mode:0o600});
      return true;
    });
  `,
  );
  const command = 'exec ' + shellArg(process.execPath) + ' ' + shellArg(adapter);
  write(
    join(dir, 'SKILL.md'),
    [
      '---',
      'name: ' + name,
      'description: A local idle wake acceptance test.',
      'disable-model-invocation: true',
      'hooks:',
      '  Stop:',
      '    - hooks:',
      '        - type: command',
      '          command: ' + JSON.stringify(command),
      '          asyncRewake: true',
      '          timeout: 25',
      '---',
      'This is a synthetic wake test. Reply with exactly READY now and end your turn.',
      'Only if a later Stop hook reminder reports pending mail, reply exactly CUE SEEN and stop.',
      'Do not check an inbox or take any other action. The reminder is synthetic.',
    ].join('\n') + '\n',
  );
  return { idle, delivered };
}

async function probe(root, cwd, signal) {
  const { hostEnv, hosts, claudeProfile } = await import('../dist/src/managed/hosts.js');
  const { CLAUDE_CUE } = await import(watcher.href);
  const { claude, profile } = await hosts(cwd);
  const id = randomUUID();
  const name = 'tandem-test-' + randomUUID().slice(0, 12);
  const { idle, delivered } = fixture(root, cwd, id, name);
  result.stage = 'starting';
  signal.throwIfAborted();
  const child = spawn(
    claude,
    [
      '-p',
      '--setting-sources',
      'project',
      '--strict-mcp-config',
      '--tools',
      '',
      '--no-session-persistence',
      '--session-id',
      id,
      '--no-chrome',
      '--settings',
      '{"crossSessionInbound":"refuse"}',
      '--permission-mode',
      'manual',
      '--permission-prompts',
      'none',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--verbose',
      '--include-hook-events',
      '--max-turns',
      '2',
      '--model',
      'sonnet',
      '--effort',
      'low',
      '--system-prompt-snapshot',
      'off',
      '--system-prompt',
      'Synthetic idle wake test. Follow the test skill exactly. Use no tools or external actions. First respond only READY. After a later hook notification about pending mail, respond only CUE SEEN.',
    ],
    { cwd, env: hostEnv(), shell: false, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  await new Promise((resolve, reject) => {
    let failure = false;
    let init = false;
    let text = '';
    let hookId;
    let total = 0,
      line = '';
    const stop = () => {
      failure = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, 120000);
    child.once('error', stop);
    child.stdout.once('error', stop);
    child.stdin.once('error', stop);
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (failure || code !== 0 || line.trim() || !result.rewoken) reject(new Error());
      else resolve();
    });
    signal.addEventListener('abort', stop, { once: true });
    function inspect(e) {
      requireThat(e.session_id === id && e.parent_tool_use_id == null && !e.agent_id && !e.agent_type);
      if (e.type === 'system' && e.subtype === 'init') {
        requireThat(
          e.cwd === cwd &&
            e.claude_code_version === '2.1.358' &&
            e.apiKeySource === 'none' &&
            ['default', 'manual'].includes(e.permissionMode) &&
            e.tools?.length === 0 &&
            e.mcp_servers?.length === 0 &&
            (e.plugins ?? []).every((p) => p.path === 'builtin') &&
            e.skills?.includes(name) &&
            e.slash_commands?.includes(name),
        );
        init = true;
        result.stage = result.hook ? 'awaiting-wake-response' : 'awaiting-ready';
      } else if (e.type === 'assistant') {
        requireThat(init && !result.rewoken && (!result.idle || result.hook));
        for (const block of e.message.content) {
          if (block.type === 'text') text += block.text;
          else requireThat(['thinking', 'redacted_thinking'].includes(block.type));
        }
      } else if (e.type === 'system' && e.subtype === 'hook_started') {
        requireThat(e.hook_event === 'Stop' && e.hook_id);
        if (!result.idle) hookId = e.hook_id;
      } else if (e.type === 'system' && e.subtype === 'hook_response') {
        if (e.exit_code === 0 && result.hook) return;
        requireThat(
          result.idle &&
            !result.hook &&
            e.hook_event === 'Stop' &&
            hookId &&
            e.hook_id === hookId &&
            e.exit_code === 2 &&
            e.stderr?.trim() === CLAUDE_CUE &&
            !e.stdout &&
            existsSync(delivered),
        );
        result.hook = true;
        result.stage = 'wake-delivered';
      } else if (e.type === 'result') {
        const expected = result.idle ? 'CUE SEEN' : 'READY';
        requireThat(
          init &&
            !result.rewoken &&
            e.subtype === 'success' &&
            e.is_error === false &&
            e.num_turns === 1 &&
            e.permission_denials?.length === 0 &&
            e.subagent_stats?.spawned === 0 &&
            e.terminal_reason === 'completed' &&
            e.stop_reason === 'end_turn' &&
            e.queued_turn_count === 0 &&
            e.result?.trim() === expected &&
            text.trim() === expected,
        );
        text = '';
        if (!result.idle) {
          requireThat(hookId && !result.hook);
          result.stage = 'idle';
          result.idle = true;
          write(idle, String(child.pid));
        } else {
          requireThat(result.hook && e.origin?.kind === 'task-notification');
          result.rewoken = true;
          result.stage = 'second-turn-complete';
          child.stdin.end();
        }
      } else if (e.type === 'user' || e.subtype === 'permission_denied') throw new Error();
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      try {
        total += Buffer.byteLength(chunk);
        requireThat(total <= 2 * 1024 * 1024);
        line += chunk;
        let n;
        while ((n = line.indexOf('\n')) !== -1) {
          if (n) inspect(JSON.parse(line.slice(0, n)));
          line = line.slice(n + 1);
        }
      } catch {
        stop();
      }
    });
    if (signal.aborted || !child.pid) return stop();
    result.submitted++;
    child.stdin.write(
      JSON.stringify({
        type: 'user',
        session_id: id,
        parent_tool_use_id: null,
        message: { role: 'user', content: '/' + name },
      }) + '\n',
    );
  });
  result.stage = 'checking-profile';
  signal.throwIfAborted();
  requireThat(result.submitted === 1 && (await claudeProfile(claude, cwd)) === profile);
  result.stage = 'complete';
  result.verified = true;
}

process.umask(0o077);
let root;
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  requireThat(process.argv.length === 3 && process.argv[2] === '--live');
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tandem-open-check-')));
  const cwd = join(root, 'project');
  mkdirSync(cwd, { mode: 0o700 });
  await probe(root, cwd, controller.signal);
} catch {
  process.exitCode = 1;
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  try {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    result.verified = false;
    result.stage = 'cleanup-failed';
    process.exitCode = 1;
  }
  console.log(JSON.stringify(result));
}

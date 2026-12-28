// Offline host smoke test. Optional arguments are absolute paths to the two native binaries.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

const name = 'tandem-relay';
const launcher = '.local/share/tandem-relay/0.5.0/dist/src/tandem.js';
const safeHook = [
  'hooks:',
  '  Stop:',
  '    - hooks:',
  '        - type: command',
  `          command: 'exec node "$HOME/${launcher}" watch-claude'`,
  '          asyncRewake: true',
  '          timeout: 2147483',
  '  UserPromptExpansion:',
  "    - matcher: '^tandem-relay$'",
  '      hooks:',
  '        - type: command',
  '          command: \'exec node "$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js" submit-claude\'',
  '          timeout: 20',
  '  PreToolUse:',
  '    - hooks:',
  '        - type: command',
  '          command: \'exec node "$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js" guard-claude\'',
  '          timeout: 5',
].join('\n');
const wakeMarker = 'TANDEM_TEST_' + randomUUID();
const source = join(import.meta.dirname, '..', 'skills', name);
const result = {
  step: 'preflight',
  codexListed: false,
  codexExpanded: false,
  claudeListed: false,
  claudeExpanded: false,
  claudeStop: false,
  claudeRewoken: false,
};

function binary(path) {
  if (!isAbsolute(path)) throw new Error();
  const file = realpathSync(path);
  const stat = statSync(file);
  if (!stat.isFile() || stat.mode & 0o022 || ![0, process.getuid()].includes(stat.uid))
    throw new Error();
  return file;
}

// Execute the actual skill command, but the only launcher in the disposable
// profile is this test double. The child has no access to a live queue via
// this stub. A second turn must contain its unique marker.
function mockLauncher(home) {
  const path = join(home, launcher);
  const marker = join(home, 'hook-ok');
  const bin = join(home, 'bin');
  mkdirSync(join(path, '..'), { recursive: true });
  mkdirSync(bin);
  // Refuse to execute a different script even if the shell has changed HOME.
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(
    join(bin, 'node'),
    '#!/bin/sh\n[ "$1" = ' + quote(path) + ' ] || exit 1\nexec ' + quote(process.execPath) + ' "$@"\n',
    { flag: 'wx', mode: 0o700 },
  );
  writeFileSync(
    path,
    `const fs = require('node:fs');
    try {
      const h = JSON.parse(fs.readFileSync(0,'utf8'));
      if (process.env.HOME !== ${JSON.stringify(home)} ||
          process.argv.length !== 3 || process.argv[1] !== ${JSON.stringify(path)} ||
          process.argv[2] !== 'watch-claude' || h.hook_event_name !== 'Stop' ||
          h.cwd !== ${JSON.stringify(join(home, 'work'))} ||
          !h.session_id || h.session_id !== process.env.CLAUDE_CODE_SESSION_ID ||
          h.agent_id || h.agent_type || h.stop_hook_active !== false) process.exit(0);
      fs.writeFileSync(${JSON.stringify(marker)},'ok',{flag:'wx',mode:0o600});
      process.stderr.write(${JSON.stringify(wakeMarker)}+'\\n');
      process.exitCode = 2;
    } catch { process.exitCode = 0; }`,
    { flag: 'wx', mode: 0o600 },
  );
  return bin;
}

function profile(root, host, base, skill, metadata) {
  const home = join(root, host);
  const cwd = join(home, 'work');
  const folder = join(home, host === 'codex' ? '.agents' : '.claude', 'skills', name);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(folder, 'agents'), { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), skill);
  writeFileSync(join(folder, 'agents', 'openai.yaml'), metadata);
  // Never inherit API keys, login shells, proxies, plugins or the user's config directories.
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1',
  };
  if (host === 'codex') {
    env.CODEX_HOME = join(home, '.codex');
    mkdirSync(env.CODEX_HOME);
    writeFileSync(
      join(env.CODEX_HOME, 'config.toml'),
      `cli_auth_credentials_store = "file"
check_for_update_on_startup = false
model_provider = "probe"
model = "local-probe"
[model_providers.probe]
name = "Local probe"
base_url = "${base}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
`,
    );
  } else {
    env.PATH = mockLauncher(home) + ':/usr/bin:/bin';
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      ANTHROPIC_BASE_URL: base,
      ANTHROPIC_API_KEY: 'offline-only',
    });
  }
  return { cwd, env };
}

// The loopback provider never forwards requests. Require the actual instructions in a user
// message, so a model seeing only the name or catalog description cannot pass the test.
function provider(prefix, instructions) {
  return createServer({ requestTimeout: 5000 }, async (req, res) => {
    try {
      const path = req.url.split('?')[0];
      const codex = path === prefix + '/v1/responses';
      if (req.method !== 'POST' || (!codex && path !== prefix + '/v1/messages')) {
        return res.writeHead(404).end();
      }
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 1024 * 1024) return res.writeHead(413).end();
      }
      const body = JSON.parse(raw);
      const messages = codex ? body.input : body.messages;
      if (
        !messages.some(
          (m) =>
            m.role === 'user' &&
            Array.isArray(m.content) &&
            m.content.some((part) => part.text?.includes(instructions)),
        )
      )
        return res.writeHead(400).end();
      if (!codex && result.claudeExpanded) {
        if (result.claudeRewoken || !JSON.stringify(messages).includes(wakeMarker))
          return res.writeHead(400).end();
        result.claudeRewoken = true;
      }
      const text = 'offline-ok';
      const events = codex
        ? [
            { type: 'response.created', response: { id: 'resp_local' } },
            {
              type: 'response.output_item.done',
              item: {
                type: 'message',
                id: result.claudeRewoken ? 'msg_wake' : 'msg_local',
                role: 'assistant',
                content: [{ type: 'output_text', text }],
              },
            },
            { type: 'response.completed', response: { id: 'resp_local', status: 'completed' } },
          ]
        : [
            {
              type: 'message_start',
              message: {
                id: 'msg_local',
                type: 'message',
                role: 'assistant',
                model: body.model,
                content: [],
                usage: { input_tokens: 0, output_tokens: 0 },
              },
            },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
            { type: 'message_stop' },
          ];
      result[codex ? 'codexExpanded' : 'claudeExpanded'] = true;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      );
    } catch {
      res.writeHead(400).end();
    }
  });
}

function run(executable, args, options, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      { ...options, timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.on('error', () => child.kill('SIGKILL'));
    if (typeof input === 'string') return child.stdin.end(input);
    // App Server expects the handshake before skills/list and exits when stdin closes.
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          if (msg.result?.codexHome !== options.env.CODEX_HOME) return child.stdin.end();
          send({ method: 'initialized' });
          send({ id: 2, method: 'skills/list', params: { cwds: [options.cwd], forceReload: true } });
        } else if (msg.id === 2 || msg.error) child.stdin.end();
      } catch {
        child.kill('SIGKILL');
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'skill_probe', version: '1' } },
    });
  }).then((stdout) =>
    stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  );
}

process.umask(0o077);
let root;
let server;
try {
  if (![2, 4].includes(process.argv.length)) throw new Error();
  const codex = binary(process.argv[2] ?? '/opt/homebrew/bin/codex');
  const local = join(userInfo().homedir, '.local/bin/claude');
  const claude = binary(process.argv[3] ?? (existsSync(local) ? local : '/opt/homebrew/bin/claude'));
  const skill = readFileSync(join(source, 'SKILL.md'), 'utf8').replaceAll('\r\n', '\n');
  const claudeSkill = readFileSync(join(source, 'claude.md'), 'utf8').replaceAll('\r\n', '\n');
  const metadata = readFileSync(join(source, 'agents', 'openai.yaml'));
  const match = /^---\n([\s\S]+?)\n---\n([\s\S]+)$/.exec(skill);
  // No injected shell commands, unreviewed hook variants or divergent bodies.
  if (
    !match ||
    !/^name: tandem-relay\ndescription: .+$/.test(match[1]) ||
    claudeSkill !== '---\n' + match[1] + '\n' + safeHook + '\n---\n' + match[2] ||
    /!\s*`/.test(skill) ||
    !match[2].trim().startsWith('# Tandem Relay')
  )
    throw new Error();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tandem-skills-')));
  const prefix = '/' + randomUUID();
  server = provider(prefix, match[2].trim());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}${prefix}`;
  const codexProfile = profile(root, 'codex', base, skill, metadata);
  const claudeProfile = profile(root, 'claude', base, claudeSkill, metadata);

  result.step = 'codex-list';
  const list = await run(codex, ['app-server', '--stdio'], codexProfile);
  const entry = list.find((e) => e.id === 2)?.result.data.find((d) => d.cwd === codexProfile.cwd);
  result.codexListed =
    entry?.skills.some(
      (s) =>
        s.name === name &&
        s.enabled &&
        s.scope === 'user' &&
        s.path === join(codexProfile.env.HOME, '.agents', 'skills', name, 'SKILL.md') &&
        s.interface?.displayName === 'Tandem Relay',
    ) ?? false;
  if (!result.codexListed) throw new Error();

  result.step = 'codex-invoke';
  const turn = await run(
    codex,
    ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--json', '-'],
    codexProfile,
    `$${name} discovery-only`,
  );
  if (
    !result.codexExpanded ||
    !turn.some((event) => event.type === 'turn.completed') ||
    !turn.some(
      (event) =>
        event.type === 'item.completed' &&
        event.item?.type === 'agent_message' &&
        event.item.text === 'offline-ok',
    )
  )
    throw new Error();

  result.step = 'claude-invoke';
  // Exercise automatic personal skill discovery. Only the temporary profile
  // is eligible, with an offline API stub and no project or local settings.
  const events = await run(
    claude,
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
    ],
    claudeProfile,
    `/${name} discovery-only`,
  );
  result.claudeListed = events.some(
    (e) =>
      e.type === 'system' &&
      e.subtype === 'init' &&
      e.skills?.includes(name) &&
      e.slash_commands?.includes(name),
  );
  result.claudeStop =
    existsSync(join(claudeProfile.env.HOME, 'hook-ok')) &&
    events.filter(
      (e) =>
        e.type === 'system' &&
        e.subtype === 'hook_response' &&
        e.hook_event === 'Stop' &&
        e.exit_code === 2,
    ).length === 1;
  if (
    !result.claudeListed ||
    !result.claudeExpanded ||
    !result.claudeStop ||
    !result.claudeRewoken ||
    !events.some((e) => e.type === 'result' && e.subtype === 'success' && e.result === 'offline-ok')
  )
    throw new Error();
  result.step = 'complete';
} catch {
  process.exitCode = 1;
} finally {
  server?.close();
  server?.closeAllConnections();
  try {
    if (root) rmSync(root, { recursive: true, maxRetries: 3 });
  } catch {
    result.cleanupFailed = true;
    process.exitCode = 1;
  }
  // Never include raw CLI output, request bodies or host-specific paths.
  console.log(JSON.stringify(result));
}

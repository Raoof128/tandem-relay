import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import * as z from 'zod/v4';
import { hostEnv } from './hosts.js';
import { inputs, isTool } from '../contract.js';
import { check, RelayError } from '../errors.js';

interface ClaudeOptions {
  cwd: string;
  binary: string;
  sessionId: string;
  instructions: string;
  prompt: string;
  configPath: string;
  tools: string[];
  hookPath?: string;
  onSpawn?: (pid: number) => void;
  onReady?: () => void;
  onTool?: (ref: string, name: string, input: unknown) => void;
  signal?: AbortSignal;
}

const used = new Set<string>();
const prefix = 'mcp__tandem__';
const config = z.strictObject({
  mcpServers: z.strictObject({
    tandem: z.strictObject({
      command: z.literal(process.execPath),
      args: z.array(z.string()).min(1),
      type: z.literal('stdio').optional(),
    }),
  }),
});
const hooks = z.strictObject({
  hooks: z.strictObject({
    PreToolUse: z
      .array(
        z.strictObject({
          matcher: z.literal('^mcp__tandem__relay_'),
          hooks: z
            .array(
              z.strictObject({
                type: z.literal('command'),
                command: z.string().startsWith('exec '),
                timeout: z.int().positive().max(15),
              }),
            )
            .length(1),
        }),
      )
      .length(1),
  }),
});
const init = z.object({
  cwd: z.string(),
  claude_code_version: z.literal('2.1.358'),
  permissionMode: z.enum(['default', 'manual']),
  apiKeySource: z.literal('none'),
  plugins: z.array(z.object({ path: z.literal('builtin') })).optional(),
  tools: z.array(z.string()),
  mcp_servers: z
    .array(
      z.object({
        name: z.literal('tandem'),
        source: z.literal('dynamic'),
        status: z.literal('connected'),
      }),
    )
    .length(1),
});

function privateJSON(path: string): unknown {
  const file = lstatSync(path);
  check(
    isAbsolute(path) &&
      file.isFile() &&
      file.nlink === 1 &&
      file.uid === process.getuid?.() &&
      (file.mode & 0o777) === 0o600 &&
      file.size <= 65536,
    'UNSAFE_STATE',
  );
  return JSON.parse(readFileSync(path, 'utf8'));
}

function preflight(opts: ClaudeOptions) {
  check(!opts.signal?.aborted, 'CANCELLED');
  check(
    z.uuidv4().safeParse(opts.sessionId).success && !used.has(opts.sessionId),
    'IDENTITY_UNVERIFIED',
  );
  check(
    opts.tools.length > 0 && opts.tools.every(isTool) && new Set(opts.tools).size === opts.tools.length,
    'INVALID_ARGUMENT',
  );
  for (const text of [opts.prompt, opts.instructions]) {
    check(
      text.trim().length && Buffer.byteLength(text) <= 65536 && !text.includes('\0'),
      'INVALID_ARGUMENT',
    );
  }
  check(isAbsolute(opts.cwd) && isAbsolute(opts.binary), 'INVALID_ARGUMENT');
  const cwd = realpathSync(opts.cwd);
  const binary = realpathSync(opts.binary);
  const executable = lstatSync(binary);
  check(
    executable.isFile() &&
      (executable.mode & 0o022) === 0 &&
      (executable.mode & 0o111) !== 0 &&
      (executable.uid === process.getuid?.() || executable.uid === 0),
    'UNSAFE_STATE',
  );
  const settings = config.safeParse(privateJSON(opts.configPath));
  check(settings.success && isAbsolute(settings.data.mcpServers.tandem.args[0]), 'UNSAFE_STATE');
  if (opts.hookPath) check(hooks.safeParse(privateJSON(opts.hookPath)).success, 'UNSAFE_STATE');
  const allowed = opts.tools.map((name) => prefix + name);
  const denied = Object.keys(inputs)
    .filter((name) => !opts.tools.includes(name))
    .map((name) => prefix + name);
  return { cwd, binary, allowed, denied };
}

// The owning controller must authenticate the profile and check every actual
// receipt. CLI success alone cannot establish delivery or a mailbox binding.
export async function runClaude(opts: ClaudeOptions): Promise<void> {
  let dir: string | undefined;
  try {
    const { cwd, binary, allowed, denied } = preflight(opts);
    used.add(opts.sessionId);
    dir = mkdtempSync(join(tmpdir(), 'tandem-instructions-'));
    const system = join(dir, 'instructions.md');
    writeFileSync(system, opts.instructions, { flag: 'wx', mode: 0o600 });
    const args = [
      '-p',
      '--restricted',
      '--strict-mcp-config',
      '--tools',
      '',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--no-chrome',
      '--session-id',
      opts.sessionId,
      '--permission-prompts',
      'none',
      '--output-format',
      'stream-json',
      '--verbose',
      '--max-turns',
      '20',
      '--model',
      'sonnet',
      '--effort',
      'low',
      '--system-prompt-snapshot',
      'off',
      '--system-prompt-file',
      system,
      '--mcp-config',
      opts.configPath,
      ...(opts.hookPath ? ['--settings', opts.hookPath] : []),
      '--allowedTools',
      allowed.join(','),
      ...(denied.length ? ['--disallowedTools', denied.join(',')] : []),
    ];
    // Keep the normal Claude sign-in but never forward API keys, gateway
    // overrides, terminal session identifiers or the broker's private home.
    const env = hostEnv();
    const child = spawn(binary, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise<void>((resolve, reject) => {
      const pending = new Set<string>();
      let initialized = false;
      let complete = false;
      let failure: string | undefined;
      let received = 0;
      let line = '';
      const fail = (code: string) => {
        if (failure) return;
        failure = code;
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      };
      const abort = () => fail('CANCELLED');
      const timeout = setTimeout(() => fail('CLAUDE_TIMEOUT'), 150000);
      child.once('error', () => fail('UNAVAILABLE'));
      child.stdin.once('error', () => fail('UNAVAILABLE'));
      child.stdout.once('error', () => fail('UNAVAILABLE'));
      child.once('close', (code) => {
        clearTimeout(timeout);
        opts.signal?.removeEventListener('abort', abort);
        if (failure || code !== 0 || !complete || line.trim())
          reject(new RelayError(failure ?? 'CLAUDE_INCOMPLETE'));
        else resolve();
      });
      opts.signal?.addEventListener('abort', abort, { once: true });
      if (opts.signal?.aborted) return abort();

      function observe(text: string) {
        const msg = JSON.parse(text);
        check(
          msg.session_id === opts.sessionId &&
            msg.parent_tool_use_id == null &&
            !msg.agent_id &&
            !msg.agent_type,
          'IDENTITY_UNVERIFIED',
        );
        if (msg.type === 'system' && msg.subtype === 'init') {
          const verified = init.safeParse(msg);
          check(
            !initialized &&
              verified.success &&
              verified.data.cwd === cwd &&
              verified.data.tools.length === allowed.length &&
              allowed.every((name) => verified.data.tools.includes(name)),
            'IDENTITY_UNVERIFIED',
          );
          initialized = true;
          opts.onReady?.();
        } else if (msg.type === 'result') {
          check(
            initialized &&
              !complete &&
              msg.subtype === 'success' &&
              pending.size === 0 &&
              msg.is_error === false &&
              Array.isArray(msg.permission_denials) &&
              !msg.permission_denials.length,
            'CLAUDE_INCOMPLETE',
          );
          complete = true;
        } else if (msg.type === 'assistant' || msg.type === 'user') {
          check(initialized && !complete && msg.parent_tool_use_id === null, 'IDENTITY_UNVERIFIED');
          if (Array.isArray(msg.message?.content)) {
            for (const block of msg.message.content) {
              if (block.type === 'tool_use') {
                check(
                  msg.type === 'assistant' &&
                    allowed.includes(block.name) &&
                    typeof block.id === 'string' &&
                    block.id &&
                    !pending.has(block.id),
                  'IDENTITY_UNVERIFIED',
                );
                pending.add(block.id);
                opts.onTool?.(block.id, block.name.slice(prefix.length), block.input);
              } else if (block.type === 'tool_result') {
                check(
                  msg.type === 'user' && !block.is_error && pending.delete(block.tool_use_id),
                  'CLAUDE_TOOL_FAILED',
                );
              }
            }
          }
        } else if (msg.type === 'system' && msg.subtype === 'permission_denied') fail('CLAUDE_DENIED');
      }
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (text: string) => {
        if (failure) return;
        try {
          received += Buffer.byteLength(text);
          check(received <= 8 * 1024 * 1024, 'SIZE_LIMIT');
          line += text;
          let i: number;
          while ((i = line.indexOf('\n')) !== -1) {
            check(i <= 1024 * 1024, 'SIZE_LIMIT');
            if (i > 0) observe(line.slice(0, i));
            line = line.slice(i + 1);
          }
          check(line.length <= 1024 * 1024, 'SIZE_LIMIT');
        } catch (error) {
          fail(error instanceof RelayError ? error.code : 'CLAUDE_INVALID_STREAM');
        }
      });
      try {
        if (child.pid === undefined) return fail('UNAVAILABLE');
        opts.onSpawn?.(child.pid);
        if (!failure) child.stdin.end(opts.prompt);
      } catch {
        fail('IDENTITY_UNVERIFIED');
      }
    });
  } catch (error) {
    throw error instanceof RelayError ? error : new RelayError('UNAVAILABLE');
  } finally {
    if (dir)
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        throw new RelayError('CLEANUP_FAILED');
      }
  }
}

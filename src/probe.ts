import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';

type Binaries = Partial<Record<'codex' | 'claude', string>>;

// Never execute a checkout's PATH entry, shell alias, or a project-supplied command.
function executable(name: keyof Binaries, override?: string): string | undefined {
  const choices =
    override === undefined
      ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', join(homedir(), '.local/bin')].map((root) =>
          join(root, name),
        )
      : [override];
  for (const path of choices) {
    if (!isAbsolute(path)) continue;
    try {
      const resolved = realpathSync(path);
      const file = statSync(resolved);
      if (override === undefined && resolved.startsWith(process.cwd() + sep)) continue;
      if (
        file.isFile() &&
        (file.mode & 0o022) === 0 &&
        (file.uid === 0 || file.uid === process.getuid?.())
      )
        return resolved;
    } catch {
      // Installation in this location is optional.
    }
  }
  return undefined;
}

function inspect(home: string | undefined, name: keyof Binaries, override?: string) {
  const path = home && executable(name, override);
  const run = (...args: string[]) => {
    if (!home || !path) return '';
    try {
      const result = spawnSync(path, args, {
        cwd: home,
        shell: false,
        timeout: 4000,
        maxBuffer: 65_536,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          LANG: 'C',
          HOME: home,
          TMPDIR: home,
          CODEX_HOME: join(home, '.codex'),
          CLAUDE_CONFIG_DIR: join(home, '.claude'),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
        },
      });
      return result.status === 0 && !result.error ? result.stdout.trim() : '';
    } catch {
      return '';
    }
  };
  const format =
    name === 'codex'
      ? /^codex-cli (\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:alpha|beta|rc)\.\d{1,5})?)$/
      : /^(\d{1,5}\.\d{1,5}\.\d{1,5}) \(Claude Code\)$/;
  const version = format.exec(run('--version'))?.[1] ?? null;
  return {
    info: {
      version,
      status: version ? 'detected' : 'unavailable',
      identityVerified: false as const,
      wakeEnabled: false as const,
    },
    hasHelp(command: string, flags: string[]) {
      if (!version) return false;
      const output = run(command, '--help');
      return output.includes(name + ' ' + command) && flags.every((flag) => output.includes(flag));
    },
  };
}

function inspectBoth(home: string | undefined, paths: Binaries) {
  const codex = inspect(home, 'codex', paths.codex);
  const claude = inspect(home, 'claude', paths.claude);
  return {
    node: process.versions.node,
    sqlite: process.versions.sqlite,
    codex: {
      ...codex.info,
      queueHelp: codex.hasHelp('queue', ['--thread', '--message', '--remote', 'unix://PATH']),
      appServerHelp: codex.hasHelp('app-server', ['generate-ts', 'generate-json-schema', '--listen']),
    },
    claude: { ...claude.info, agentsHelp: claude.hasHelp('agents', ['--json', '--cwd']) },
  };
}

/** Operator diagnostics only. Caller-supplied paths must be trusted by the operator. */
export function probe(paths: Binaries = {}) {
  let dir: string | undefined;
  let report: ReturnType<typeof inspectBoth>;
  let cleanupFailed = false;
  try {
    dir = mkdtempSync(join(tmpdir(), 'relay-probe-'));
    const home = realpathSync(dir);
    for (const name of ['.codex', '.claude']) mkdirSync(join(home, name), { mode: 0o700 });
    report = inspectBoth(home, paths);
  } catch {
    report = inspectBoth(undefined, paths);
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        cleanupFailed = true;
      }
    }
  }
  return { ...report, cleanupFailed };
}

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { check, RelayError } from '../errors.js';

const run = promisify(execFile);
const home = userInfo().homedir;

export function hostEnv() {
  const { username } = userInfo();
  return {
    HOME: home,
    USER: username,
    LOGNAME: username,
    TMPDIR: tmpdir(),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    ENABLE_TOOL_SEARCH: 'false',
  };
}
function executable(candidates: string[]) {
  for (const candidate of candidates) {
    try {
      const path = realpathSync(candidate);
      const st = lstatSync(path);
      if (
        st.isFile() &&
        (st.mode & 0o111) !== 0 &&
        (st.mode & 0o022) === 0 &&
        (st.uid === 0 || st.uid === process.getuid?.())
      )
        return path;
    } catch {
      /* Try the next standard install location, never a PATH shim. */
    }
  }
  throw new RelayError('HOST_MISSING');
}
async function read(binary: string, args: string[], cwd: string, exitError = 'HOST_CHECK_FAILED') {
  try {
    const { stdout } = await run(binary, args, {
      cwd,
      env: hostEnv(),
      maxBuffer: 32768,
      timeout: 25000,
      killSignal: 'SIGKILL',
    });
    return stdout.trim();
  } catch (error) {
    // A nonzero exit can report a signed-out client. A timeout or failed
    // launch leaves the account unknown and is safe to check again.
    if (error instanceof Error && 'code' in error && typeof error.code === 'number')
      throw new RelayError(exitError);
    throw new RelayError('HOST_CHECK_FAILED');
  }
}
export async function claudeProfile(binary: string, cwd: string) {
  const status = await read(
    binary,
    ['--restricted', 'auth', 'status', '--json'],
    cwd,
    'CLAUDE_LOGIN_REQUIRED',
  );
  try {
    const a = JSON.parse(status);
    check(
      a.loggedIn === true &&
        a.authMethod === 'claude.ai' &&
        a.apiProvider === 'firstParty' &&
        typeof a.email === 'string' &&
        a.email &&
        typeof a.orgId === 'string' &&
        a.orgId,
      'CLAUDE_LOGIN_REQUIRED',
    );
    return createHash('sha256')
      .update(JSON.stringify([a.email, a.orgId]))
      .digest('hex');
  } catch {
    throw new RelayError('CLAUDE_LOGIN_REQUIRED');
  }
}
export async function hosts(cwd: string) {
  const codex = executable([
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    join(home, '.local/bin/codex'),
  ]);
  const claude = executable([
    join(home, '.local/bin/claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ]);
  const [cx, cl, profile] = await Promise.all([
    read(codex, ['--version'], cwd),
    read(claude, ['--version'], cwd),
    claudeProfile(claude, cwd),
  ]);
  check(cx === 'codex-cli 0.180.0' && cl === '2.1.358 (Claude Code)', 'UNTESTED_CLIENT_VERSION');
  return { codex, claude, profile, versions: { codex: cx, claude: cl } };
}

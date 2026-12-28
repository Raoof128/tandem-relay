import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../errors.js';
import { requestIpc } from '../ipc.js';
import { serveMcp } from '../mcp.js';
import { hookClaim } from './gate.js';
import { inputText } from './input.js';

async function main([mode, dir, ...extra]: string[]) {
  check(dir && !extra.length && ['hook', 'claude', 'codex'].includes(mode), 'INVALID_ARGUMENT');
  const role = mode === 'hook' ? 'admin' : 'adapter';
  const key = readFileSync(join(dir, role + '.key'));
  const path = join(dir, 'g.sock');
  if (mode === 'hook') {
    const value = JSON.parse(await inputText(65536));
    await requestIpc(
      path,
      role,
      key,
      hookClaim(value, process.ppid, process.env.CLAUDE_CODE_SESSION_ID),
    );
    return;
  }
  await serveMcp(async (call, meta, signal) => {
    const codex = mode === 'codex';
    check(codex ? !('claudecode/toolUseId' in meta) : !('threadId' in meta), 'IDENTITY_UNVERIFIED');
    return requestIpc(
      path,
      role,
      key,
      {
        ...call,
        pid: process.ppid,
        session: codex ? meta.threadId : process.env.CLAUDE_CODE_SESSION_ID,
        ref: codex ? meta.tandemCall : meta['claudecode/toolUseId'],
      },
      signal,
    );
  });
}
process.umask(0o077);
main(process.argv.slice(2)).catch(() => {
  process.stderr.write('Tandem Relay denied this call.\n');
  process.exitCode = 2;
});

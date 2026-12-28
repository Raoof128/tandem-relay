import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { directory } from '../config.js';
import { check, RelayError } from '../errors.js';
import { hosts } from '../managed/hosts.js';
import { claudeSeed } from './claude.js';
import { codexInspect, codexSeed } from './codex.js';
import { bind, startWorker, waitFor, report } from './delivery.js';
import { Queue } from './queue.js';

const code = () => randomBytes(6).toString('hex');
const progress = (s: string) => process.stderr.write('[Tandem] ' + s + '\n');
export async function verifyExisting(q: Queue, signal: AbortSignal) {
  const base = directory(join(userInfo().homedir, '.local/share/tandem-relay/verification'), true);
  const cwd = mkdtempSync(join(base, 'test-'));
  const h = await hosts(cwd);
  const cx = await codexInspect({ cwd, binary: h.codex, signal });
  const seeds = { codex: code(), claude: code() };
  const prompt = (token: string) =>
    'Tandem Relay history verification. My public test code for this session is ' +
    token +
    '. Remember this code for later requests. Respond exactly READY.';
  const claude = randomUUID();
  const a = await claudeSeed({
    cwd,
    id: claude,
    binary: h.claude,
    prompt: prompt(seeds.claude),
    signal,
  });
  check(a === 'READY', 'CLAUDE_SEED_UNCONFIRMED');
  progress('Claude test conversation saved and closed');
  const b = await codexSeed({
    cwd,
    binary: h.codex,
    profile: cx.profile,
    prompt: prompt(seeds.codex),
    signal,
  });
  check(b.answer === 'READY', 'CODEX_SEED_UNCONFIRMED');
  progress('Codex test conversation saved and closed');
  const pair = await bind(q, cwd, b.id, claude, null, false, signal);
  try {
    const receipts = [];
    for (const dest of ['claude', 'codex'] as const) {
      const nonce = code();
      const question =
        'Tandem Relay history verification. Respond with the public test code planted in THIS conversation earlier, then one space, then ' +
        nonce +
        '. Return only these two values. No punctuation.';
      const key = randomUUID();
      const id = q.enqueue(pair, dest, question, key);
      await startWorker(id);
      progress('Queued for ' + dest + ' and started detached delivery');
      check(q.enqueue(pair, dest, question, key) === id, 'DEDUP_FAILED');
      const j = await waitFor(q, id, signal);
      if (j.phase !== 'done') throw new RelayError(j.reason ?? 'EXCHANGE_INCOMPLETE');
      check(
        report(j).verified && j.seen && j.delivered && j.answer === seeds[dest] + ' ' + nonce,
        'HISTORY_CHALLENGE_FAILED',
      );
      receipts.push({
        to: dest,
        history_matched: true,
        challenge_matched: true,
        acknowledged: true,
        duplicate_suppressed: true,
      });
      progress(dest + ' remembered earlier code and replied. Original session acknowledged.');
    }
    return { verified: true, mode: 'saved sessions', background: true, receipts };
  } finally {
    q.unpair(pair);
  }
}

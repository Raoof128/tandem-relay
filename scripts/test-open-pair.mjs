// Real model use is opt-in. No existing operator project, conversation ID,
// message or endpoint can be passed to this live fixture.
import { mkdtempSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { directory } from '../dist/src/config.js';
import { Queue, terminal } from '../dist/src/existing/queue.js';
import { bind, startWorker, report } from '../dist/src/existing/delivery.js';
import { RelayError, check } from '../dist/src/errors.js';
import { testCall } from './open-inbox.mjs';
const result = { stage: 'preflight', verified: false, manualArms: 0, automaticRearms: 0, runs: [] };
const progress = (stage) => {
  result.stage = stage;
  process.stderr.write('[Tandem] ' + stage + '\n');
};
async function main() {
  const soak = process.argv.length === 4 && process.argv[3] === '--soak';
  check((process.argv.length === 3 || soak) && process.argv[2] === '--live', 'EXPLICIT_LIVE_ONLY');
  process.umask(0o077);
  const { startTestClaude } = await import('./fixture-open-claude.mjs');
  const { startTestCodex } = await import('./fixture-open-codex.mjs');
  const workspace = directory(join(userInfo().homedir, '.local/share/tandem-relay/verification'), true);
  const cwd = mkdtempSync(join(workspace, 'open-'));
  const control = new AbortController();
  const stop = () => control.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const signal = AbortSignal.any([control.signal, AbortSignal.timeout(soak ? 645000 : 400000)]);
  const q = new Queue();
  const file = join(cwd, '.test-pair');
  let codex, claude, pair;
  try {
    progress('start open Claude');
    claude = await startTestClaude(cwd, signal, join(import.meta.dirname, 'open-inbox.mjs'));
    progress('start open Codex');
    codex = await startTestCodex(cwd, signal, async (id, name, args) => {
      check(codex && id === codex.id, 'TEST_IDENTITY');
      try {
        const value = await testCall(cwd, 'codex', id, name, args, signal);
        progress('Codex ' + name + ' accepted');
        return value;
      } catch (e) {
        progress('Codex call denied ' + (e instanceof RelayError ? e.code : 'UNAVAILABLE'));
        throw e;
      }
    });
    progress('bind exact open sessions');
    pair = await bind(q, cwd, codex.id, claude.id, codex.socket, true, signal);
    writeFileSync(file, pair, { mode: 0o600, flag: 'wx' });
    const watchActive = () =>
      q.list(cwd).some((row) => row.id === pair && row.watch_until > Date.now());
    const requireWatch = async (count) => {
      for (let i = 0; i < 100 && !watchActive(); i++) await delay(100, undefined, { signal });
      check(watchActive(), 'TEST_WATCH_MISSING');
      claude.checkActive(count);
    };
    progress('arm Claude Stop hook once');
    await claude.arm();
    result.manualArms++;
    await requireWatch(0);
    const start = performance.now();
    if (soak) {
      progress('leave both clients idle for 245 seconds');
      while (performance.now() - start < 245000) {
        await delay(1000, undefined, { signal });
        codex.check();
        check(watchActive(), 'TEST_WATCH_LOST');
        claude.checkActive(0);
      }
    }
    result.firstIdleMs = Math.floor(performance.now() - start);
    for (const to of ['claude', 'codex']) {
      signal.throwIfAborted();
      const challenge = randomBytes(6).toString('hex');
      const id = q.enqueue(pair, to, 'PING ' + challenge, randomUUID());
      await startWorker(id);
      const deadline = Date.now() + 155000;
      let last = '';
      const receipt = async () => {
        while (!signal.aborted && Date.now() < deadline) {
          codex.check();
          const job = q.job(id);
          const stage = to + ' ' + (job.delivered ? 'reply' : 'question') + ' ' + job.phase;
          if (stage !== last) {
            last = stage;
            progress(stage);
          }
          if (terminal(job.phase)) {
            check(job.phase === 'done', job.reason ?? 'INCOMPLETE');
            check(
              report(job).verified && job.seen && job.answer === 'PONG ' + challenge,
              'TEST_RECEIPT',
            );
            return;
          }
          await delay(400, undefined, { signal });
        }
        throw new RelayError('TEST_TIMEOUT');
      };
      await Promise.all([receipt(), claude.wake()]);
      await codex.waitForIdle();
      codex.check();
      await requireWatch(result.automaticRearms + 1);
      result.automaticRearms++;
      progress('verified automatic Claude rearm after ' + to + ' delivery');
      result.runs.push({ to, challenge: true, returned: true, acknowledged: true });
      await delay(3000, undefined, { signal });
    }
    await requireWatch(2);
    result.verified = true;
    progress('complete');
  } finally {
    if (pair) q.unpair(pair);
    if (existsSync(file)) unlinkSync(file);
    control.abort();
    await Promise.allSettled([codex?.close(), claude?.close()]);
    q.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
try {
  await main();
} catch (error) {
  result.error = error instanceof RelayError ? error.code : 'OPEN_TEST_FAILED';
  process.exitCode = 1;
}
console.log(JSON.stringify(result));

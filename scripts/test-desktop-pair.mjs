import { join, dirname, basename } from 'node:path';
import { userInfo } from 'node:os';
import { readFileSync, realpathSync, lstatSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Queue, queueRoot, terminal } from '../dist/src/existing/queue.js';
import { validateLocation, startWorker, report } from '../dist/src/existing/delivery.js';
import { check, RelayError } from '../dist/src/errors.js';
const result = { verified: false, runs: [] };
const step = (s) => process.stderr.write('[Desktop] ' + s + '\n');
async function main() {
  process.umask(0o077);
  check(process.argv.length === 4 && process.argv[2] === '--live', 'EXPLICIT_LIVE_ONLY');
  const cwd = realpathSync(process.argv[3]);
  const base = join(userInfo().homedir, '.local/share/tandem-relay/verification');
  const info = lstatSync(cwd);
  check(
    dirname(cwd) === base &&
      /^desktop-[a-zA-Z0-9]{6}$/.test(basename(cwd)) &&
      info.isDirectory() &&
      info.uid === process.getuid() &&
      !(info.mode & 0o077),
    'TEST_SCOPE',
  );
  const file = join(cwd, '.verification');
  const stat = lstatSync(file);
  check(
    stat.isFile() &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077) &&
      stat.nlink === 1 &&
      stat.size < 1024,
    'TEST_SCOPE',
  );
  const ids = JSON.parse(readFileSync(file, 'utf8'));
  check(ids.cwd === cwd, 'TEST_SCOPE');
  const q = new Queue();
  const db = new DatabaseSync(join(queueRoot(), 'queue.sqlite'), { readOnly: true });
  try {
    const p = q.byRoot('claude', ids.claude, cwd);
    check(p.codex === ids.codex && p.watch && p.pin?.startsWith('desktop:'), 'TEST_BINDING');
    validateLocation(cwd, p.seal);
    const watch = () =>
      db.prepare('SELECT nonce FROM watches WHERE pair=? AND until_ms>?').get(p.id, Date.now())?.nonce;
    let active = watch();
    check(active, 'TEST_NEEDS_ARM');
    step('found enrolled desktop pair and active Claude watch');
    for (const to of ['codex', 'claude']) {
      const token = randomBytes(6).toString('hex');
      const key = randomUUID();
      const id = q.enqueue(p.id, to, 'PING ' + token, key);
      check(q.enqueue(p.id, to, 'PING ' + token, key) === id, 'DUPLICATE');
      await startWorker(id);
      const deadline = Date.now() + 300000;
      let last = '';
      for (;;) {
        const j = q.job(id);
        const stage = to + ' ' + (j.delivered ? 'reply' : 'question') + ' ' + j.phase;
        if (stage !== last) {
          step(stage);
          last = stage;
        }
        if (terminal(j.phase)) {
          check(j.phase === 'done', j.reason ?? 'UNCONFIRMED');
          check(report(j).verified && j.seen && j.answer === 'PONG ' + token, 'ANSWER_MISMATCH');
          break;
        }
        check(Date.now() < deadline, 'DESKTOP_TIMEOUT');
        await delay(500);
      }
      for (let i = 0; i < 120 && (!watch() || watch() === active); i++) await delay(500);
      const next = watch();
      check(next && next !== active, 'CLAUDE_NOT_REARMED');
      active = next;
      result.runs.push({
        to,
        challenge: true,
        returned: true,
        acknowledged: true,
        duplicateSuppressed: true,
        watchReplaced: true,
      });
      step('verified answer, receipt and automatic rearm');
    }
    result.verified = true;
  } finally {
    db.close();
    q.close();
  }
}
try {
  await main();
} catch (e) {
  result.error = e instanceof RelayError ? e.code : 'DESKTOP_TEST_FAILED';
  process.exitCode = 1;
}
console.log(JSON.stringify(result));

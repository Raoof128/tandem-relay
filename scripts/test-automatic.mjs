import { execFileSync } from 'node:child_process';
import { join, dirname, basename } from 'node:path';
import { userInfo } from 'node:os';
import { readFileSync, realpathSync, lstatSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Queue, queueRoot, terminal } from '../dist/src/existing/queue.js';
import { validateLocation, report } from '../dist/src/existing/delivery.js';
import { check, RelayError } from '../dist/src/errors.js';
const result = { verified: false, mode: 'desktop automatic', runs: [] };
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
  // Use the installed operator interface and an empty test workspace. No
  // app UI or interactive receive, answer or acknowledgment command exists
  // in the runner. It can only enqueue, observe and revoke.
  const launcher = join(userInfo().homedir, '.local/share/tandem-relay/0.5.0/dist/src/tandem.js');
  const cli = (args, input = '') =>
    JSON.parse(
      execFileSync(process.execPath, [launcher, ...args], {
        cwd,
        env: { HOME: userInfo().homedir, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
        encoding: 'utf8',
        input,
        timeout: 100000,
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
  const q = new Queue();
  const db = new DatabaseSync(join(queueRoot(), 'queue.sqlite'), { readOnly: true });
  let bound;
  try {
    check(!q.list(cwd).length, 'TEST_ACTIVE');
    const reply = cli(['pair', '--automatic', '--codex', ids.codex, '--claude', ids.claude]);
    bound = reply.pair;
    check(bound && reply.automatic_text === true, 'TEST_BINDING');
    step('paired existing desktop conversations');
    const p = q.byRoot('claude', ids.claude, cwd);
    check(
      p.id === bound && p.codex === ids.codex && p.watch && p.pin?.startsWith('desktop:auto:'),
      'TEST_BINDING',
    );
    validateLocation(cwd, p.seal);
    const watch = () =>
      db.prepare('SELECT nonce FROM watches WHERE pair=? AND until_ms>?').get(p.id, Date.now())?.nonce;
    for (let i = 0; i < 40 && !watch(); i++) await delay(500);
    let active = watch();
    check(active, 'TEST_NEEDS_ARM');
    step('found enrolled desktop pair and active Claude watch');
    for (const to of ['codex', 'claude']) {
      const token = randomBytes(6).toString('hex');
      const key = randomUUID();
      const send = () =>
        cli(['send', '--pair', bound, '--to', to, '--key', key], 'PING ' + token + '\n');
      const { id } = send();
      check(id && send().id === id, 'DUPLICATE');
      const deadline = Date.now() + 300000;
      let last = '';
      for (;;) {
        const j = q.job(id);
        const stage = to + ' ' + (j.delivered ? 'reply' : 'question') + ' ' + j.phase;
        if (stage !== last) {
          step(stage);
          last = stage;
        }
        check(j.phase !== 'read', 'INTERACTIVE_PATH');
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
    try {
      if (bound) {
        q.unpair(bound);
        check(!q.list(cwd).length, 'CLEANUP');
        step('unpaired both test conversations');
      }
    } finally {
      db.close();
      q.close();
    }
  }
}
try {
  await main();
} catch (e) {
  result.verified = false;
  const safe = String(e.stderr ?? '').match(/"error":"([A-Z_]+)"/);
  result.error = e instanceof RelayError ? e.code : (safe?.[1] ?? 'DESKTOP_TEST_FAILED');
  process.exitCode = 1;
}
console.log(JSON.stringify(result));

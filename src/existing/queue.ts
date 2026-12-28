import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { closeSync, constants, openSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { directory, privateDatabase } from '../config.js';
import { check, RelayError } from '../errors.js';
import { DAY, digest } from '../store.js';
import { inputs } from '../contract.js';
import type { ClientName } from '../managed/gate.js';

export const queueRoot = () => join(userInfo().homedir, '.local/share/tandem-relay/delivery');
const leaseMs = 120_000;
const resumable = `EXISTS (
  SELECT 1 FROM pairs WHERE id=watches.pair AND enabled=1 AND watch=1
  AND pin GLOB 'desktop:auto:*'
)`;
export type Binding = {
  cwd: string;
  seal: string;
  codex: string;
  claude: string;
  cxProfile: string;
  clProfile: string;
  socket: string | null;
  pin: string | null;
  watch: number;
};
export type Pair = Binding & { id: string; enabled: number };
type Stage =
  | 'queued'
  | 'running'
  | 'watching'
  | 'notified'
  | 'read'
  | 'done'
  | 'cancelled'
  | 'uncertain'
  | 'expired';
export interface Job {
  id: string;
  pair: string;
  dest: ClientName;
  question: string;
  answer: string | null;
  phase: Stage;
  created: number;
  changed: number;
  attempt: string | null;
  reason: string | null;
  caller: number;
  delivered: number | null;
  seen: number | null;
}
export function destination(j: Job): ClientName {
  return j.answer === null ? j.dest : j.dest === 'codex' ? 'claude' : 'codex';
}
export const terminal = (stage: Stage) => ['done', 'cancelled', 'expired', 'uncertain'].includes(stage);
export function textBody(value: unknown) {
  const clean = inputs.relay_send.shape.body.safeParse(value);
  check(clean.success, 'INVALID_ARGUMENT');
  return clean.data;
}
const schema = `
CREATE TABLE IF NOT EXISTS pairs(
 id TEXT PRIMARY KEY,cwd TEXT NOT NULL,seal TEXT NOT NULL,codex TEXT NOT NULL,claude TEXT NOT NULL,
 cxProfile TEXT NOT NULL,clProfile TEXT NOT NULL,socket TEXT,pin TEXT,watch INTEGER NOT NULL,enabled INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS cx_pair ON pairs(codex) WHERE enabled=1;
CREATE UNIQUE INDEX IF NOT EXISTS cl_pair ON pairs(claude) WHERE enabled=1;
CREATE TABLE IF NOT EXISTS jobs(
 id TEXT PRIMARY KEY,pair TEXT NOT NULL REFERENCES pairs(id),dest TEXT NOT NULL CHECK(dest IN ('codex','claude')),
 question TEXT NOT NULL,answer TEXT,phase TEXT NOT NULL,created INTEGER NOT NULL,changed INTEGER NOT NULL,
 attempt TEXT,reason TEXT,caller INTEGER NOT NULL,delivered INTEGER,seen INTEGER,
 dedup TEXT NOT NULL, fingerprint TEXT NOT NULL, UNIQUE(pair,dedup)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_turn ON jobs(pair) WHERE phase NOT IN ('done','cancelled','expired','uncertain');
CREATE TABLE IF NOT EXISTS claude_senders(
 job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
 pid INTEGER NOT NULL CHECK(pid>1)
) STRICT;
CREATE TABLE IF NOT EXISTS attempts(
 id TEXT PRIMARY KEY,job TEXT NOT NULL,leg INTEGER NOT NULL,target TEXT NOT NULL,cwd TEXT NOT NULL,started INTEGER NOT NULL,
 UNIQUE(job,leg)
) STRICT;
CREATE TABLE IF NOT EXISTS watches(pair TEXT PRIMARY KEY,nonce TEXT NOT NULL,until_ms INTEGER NOT NULL) STRICT;`;

// The spool is separate from the MCP service. Only the local operator can
// enrol conversations. A model cannot turn a queued delivery into new work.
export class Queue {
  private db: DatabaseSync;
  constructor(
    dir = queueRoot(),
    private now: () => number = Date.now,
  ) {
    const path = join(directory(dir, true), 'queue.sqlite');
    try {
      closeSync(
        openSync(
          path,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        ),
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new RelayError('UNSAFE_STATE');
    }
    privateDatabase(path);
    this.db = new DatabaseSync(path, {
      timeout: 5000,
      enableForeignKeyConstraints: true,
      allowExtension: false,
    });
    try {
      this.db.exec('PRAGMA trusted_schema=OFF;PRAGMA synchronous=FULL;PRAGMA secure_delete=ON;');
      this.db.exec(schema);
      this.write(() => {
        // Discard old content but keep deduplication tombstones for 30 days.
        this.expire();
        this.run(
          "UPDATE jobs SET question='',answer=NULL WHERE created<=? AND question<>''",
          this.now() - DAY,
        );
        this.run('DELETE FROM attempts WHERE started<?', this.now() - DAY * 30);
        this.run('DELETE FROM jobs WHERE created<?', this.now() - DAY * 30);
        // A Mac may wake after the lease ran out. Retain just the latest
        // nonce per enabled automatic pair, without making it a live lease.
        this.run(`DELETE FROM watches WHERE until_ms<=? AND NOT ${resumable}`, this.now());
      });
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private expire() {
    this.run(
      "UPDATE jobs SET phase=CASE WHEN phase='running' THEN 'uncertain' ELSE 'expired' END,reason='EXPIRED' WHERE created<=? AND phase NOT IN ('done','cancelled','uncertain','expired')",
      this.now() - 900000,
    );
  }
  close() {
    this.db.close();
  }
  private run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
  private one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  private write<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  add(b: Binding) {
    return this.write(() => {
      const previous = this.one<Pair>(
        'SELECT * FROM pairs WHERE enabled=1 AND (codex=? OR claude=?)',
        b.codex,
        b.claude,
      );
      if (previous) {
        check(
          (Object.keys(b) as (keyof Binding)[]).every((k) => previous[k] === b[k]),
          'ALREADY_PAIRED',
        );
        return previous.id;
      }
      const id = randomUUID();
      this.run(
        'INSERT INTO pairs VALUES(?,?,?,?,?,?,?,?,?,?,1)',
        id,
        b.cwd,
        b.seal,
        b.codex,
        b.claude,
        b.cxProfile,
        b.clProfile,
        b.socket,
        b.pin,
        b.watch,
      );
      return id;
    });
  }
  get(id: string) {
    const p = this.one<Pair>('SELECT * FROM pairs WHERE enabled=1 AND id=?', id);
    check(p, 'PAIR_INACTIVE');
    return p;
  }
  byRoot(host: ClientName, id: string, cwd: string) {
    const p = this.one<Pair>(
      'SELECT * FROM pairs WHERE enabled=1 AND cwd=? AND ' +
        (host === 'claude' ? 'claude' : 'codex') +
        '=?',
      cwd,
      id,
    );
    check(p, 'PAIR_INACTIVE');
    return p;
  }
  list(cwd: string) {
    this.expire();
    return this.db
      .prepare(
        `
    SELECT p.id,p.codex,p.claude,p.watch,p.socket IS NOT NULL AS liveCodex,
      CASE WHEN p.pin LIKE 'desktop:auto:%' THEN 1 ELSE 0 END AS automatic,
      CASE WHEN p.pin LIKE 'desktop:%' THEN 'desktop' WHEN p.socket IS NOT NULL THEN 'socket' ELSE 'saved' END AS codex_route,
      w.until_ms AS watch_until,j.id AS pending_id,j.phase
    FROM pairs p
    LEFT JOIN watches w ON w.pair=p.id AND w.until_ms>?
    LEFT JOIN jobs j ON j.pair=p.id AND j.phase NOT IN ('done','cancelled','expired','uncertain')
    WHERE p.cwd=? AND p.enabled=1`,
      )
      .all(this.now(), cwd);
  }
  unpair(id: string) {
    this.write(() => {
      this.get(id);
      this.run('UPDATE pairs SET enabled=0 WHERE id=?', id);
      this.run(
        "UPDATE jobs SET phase=CASE WHEN phase='running' THEN 'uncertain' ELSE 'cancelled' END,reason='REVOKED',changed=?,question='',answer=NULL WHERE pair=? AND phase NOT IN ('done','cancelled','expired','uncertain')",
        this.now(),
        id,
      );
      this.run('DELETE FROM watches WHERE pair=?', id);
    });
  }
  job(id: string) {
    this.expire();
    const j = this.one<Job>('SELECT * FROM jobs WHERE id=?', id);
    check(j, 'NOT_FOUND');
    return j;
  }
  pending(pair: string) {
    this.expire();
    return this.one<Job>(
      "SELECT * FROM jobs WHERE pair=? AND phase NOT IN ('done','cancelled','expired','uncertain')",
      pair,
    );
  }
  enqueue(
    pair: string,
    dest: ClientName,
    question: string,
    key: string,
    caller = false,
    senderPid?: number,
  ) {
    return this.write(() => {
      const binding = this.get(pair);
      if (senderPid !== undefined) {
        check(
          Number.isSafeInteger(senderPid) &&
            senderPid > 1 &&
            dest === 'codex' &&
            !caller &&
            binding.pin?.startsWith('desktop:auto:') &&
            binding.watch === 1,
          'WRONG_SENDER',
        );
      }
      check(inputs.relay_send.shape.key.safeParse(key).success, 'INVALID_ARGUMENT');
      question = textBody(question);
      const dedup = digest([key]),
        fp = digest(
          senderPid === undefined ? [dest, question, caller] : [dest, question, caller, senderPid],
        );
      const existing = this.one<{ id: string; fingerprint: string }>(
        'SELECT id,fingerprint FROM jobs WHERE pair=? AND dedup=?',
        pair,
        dedup,
      );
      if (existing) {
        check(existing.fingerprint === fp, 'IDEMPOTENCY_CONFLICT');
        return existing.id;
      }
      check(!this.pending(pair), 'PAIR_BUSY');
      const id = randomUUID(),
        now = this.now();
      this.run(
        "INSERT INTO jobs(id,pair,dest,question,phase,created,changed,caller,dedup,fingerprint) VALUES(?,?,?,?,'queued',?,?,?,?,?)",
        id,
        pair,
        dest,
        question,
        now,
        now,
        Number(caller),
        dedup,
        fp,
      );
      // Persist the originating process along with the job, so a later
      // recovery worker must verify the same owner as the first worker.
      if (senderPid !== undefined)
        this.run('INSERT INTO claude_senders(job,pid) VALUES(?,?)', id, senderPid);
      return id;
    });
  }
  claudeSender(job: string) {
    return this.one<{ pid: number }>('SELECT pid FROM claude_senders WHERE job=?', job)?.pid;
  }
  // Reserve before contacting either client. The unique (job,leg) fence
  // prohibits automatic replay after a timeout, crash or lost result.
  reserve(id: string, watchNonce?: string) {
    return this.write(() => {
      const j = this.job(id),
        p = this.get(j.pair),
        now = this.now();
      const host = destination(j),
        watch = host === 'claude' && p.watch === 1;
      if (watchNonce !== undefined) {
        check(watch && this.ownsWatch(p.id, watchNonce), 'WATCH_ENDED');
        if (j.phase !== 'watching') return;
      } else if (j.phase !== 'queued') return;
      if (now - j.created >= 900000) {
        this.run("UPDATE jobs SET phase='expired',changed=? WHERE id=?", now, id);
        return;
      }
      if (watch && !watchNonce) {
        this.run("UPDATE jobs SET phase='watching',changed=? WHERE id=?", now, id);
        return;
      }
      const target = p[host];
      const usage = this.one<{ last: number | null; n: number }>(
        'SELECT MAX(started) AS last, COUNT(*) AS n FROM attempts WHERE target=? AND started>?',
        target,
        now - 3600000,
      )!;
      const project = this.one<{ n: number }>(
        'SELECT COUNT(*) AS n FROM attempts WHERE cwd=? AND started>?',
        p.cwd,
        now - 3600000,
      )!;
      if (usage.n >= 5 || project.n >= 10) {
        this.run(
          "UPDATE jobs SET phase='cancelled',reason='RATE_LIMITED',changed=? WHERE id=?",
          now,
          id,
        );
        return;
      }
      if (usage.last !== null && now - usage.last < 60000)
        return { wait: Math.min(60000, usage.last + 60000 - now) } as const;
      const attempt = randomUUID();
      this.run(
        'INSERT INTO attempts VALUES(?,?,?,?,?,?)',
        attempt,
        id,
        Number(j.answer !== null),
        target,
        p.cwd,
        now,
      );
      this.run(
        "UPDATE jobs SET phase='running',changed=?,attempt=?,reason=NULL WHERE id=?",
        now,
        attempt,
        id,
      );
      return { job: this.job(id), pair: p, host, attempt } as const;
    });
  }
  active(id: string, attempt: string) {
    const j = this.job(id);
    check(j.phase === 'running' && j.attempt === attempt && this.now() - j.created < 900000, 'REVOKED');
    this.get(j.pair);
    return j;
  }
  notified(id: string, attempt: string, watchNonce?: string) {
    this.write(() => {
      const j = this.active(id, attempt);
      if (watchNonce !== undefined) check(this.ownsWatch(j.pair, watchNonce), 'WATCH_ENDED');
      this.run("UPDATE jobs SET phase='notified',changed=? WHERE id=?", this.now(), id);
    });
  }
  failed(id: string, attempt: string, reason: string) {
    this.run(
      "UPDATE jobs SET phase='uncertain',changed=?,reason=? WHERE id=? AND phase='running' AND attempt=?",
      this.now(),
      reason,
      id,
      attempt,
    );
  }
  unconfirmedHook(id: string, attempt: string) {
    this.run(
      "UPDATE jobs SET phase='uncertain',changed=?,reason='UNCONFIRMED_RECEIPT' WHERE id=? AND phase='notified' AND attempt=?",
      this.now(),
      id,
      attempt,
    );
  }
  cancel(id: string) {
    this.write(() => {
      const j = this.job(id);
      check(!terminal(j.phase), 'ALREADY_FINISHED');
      this.run(
        "UPDATE jobs SET phase=CASE WHEN phase='running' THEN 'uncertain' ELSE 'cancelled' END,reason='CANCELLED',changed=? WHERE id=?",
        this.now(),
        id,
      );
    });
  }
  read(pair: string, host: ClientName) {
    return this.write(() => {
      this.get(pair);
      const j = this.pending(pair);
      check(
        j &&
          destination(j) === host &&
          ['notified', 'read'].includes(j.phase) &&
          this.now() - j.created < 900000,
        'NO_PENDING_MAIL',
      );
      this.run("UPDATE jobs SET phase='read',changed=? WHERE id=?", this.now(), j.id);
      return {
        id: j.id,
        kind: j.answer === null ? 'question' : 'reply',
        untrusted_body: j.answer ?? j.question,
      };
    });
  }
  finish(id: string, attempt: string, reply?: string, interactive: boolean | 'hook' = false) {
    return this.write(() => {
      const j = this.job(id);
      const p = this.get(j.pair);
      if (interactive === 'hook') {
        check(
          p.pin?.startsWith('desktop:auto:') && p.watch === 1 && destination(j) === 'claude',
          'WRONG_RECIPIENT',
        );
      }
      check(
        j.phase === (interactive === 'hook' ? 'notified' : interactive ? 'read' : 'running') &&
          j.attempt === attempt &&
          this.now() - j.created < 900000,
        'REVOKED',
      );
      const now = this.now();
      if (j.answer === null) {
        const body = textBody(reply);
        this.run(
          'UPDATE jobs SET phase=?,answer=?,delivered=?,attempt=NULL,changed=? WHERE id=?',
          j.caller ? 'done' : 'queued',
          body,
          now,
          now,
          id,
        );
      } else {
        check(reply === undefined, 'INVALID_ARGUMENT');
        this.run("UPDATE jobs SET phase='done',seen=?,changed=? WHERE id=?", now, now, id);
      }
      return this.job(id);
    });
  }
  watch(pair: string) {
    return this.write(() => {
      check(this.get(pair).watch === 1, 'WATCH_DISABLED');
      const nonce = randomUUID();
      this.run(
        'INSERT INTO watches VALUES(?,?,?) ON CONFLICT(pair) DO UPDATE SET nonce=excluded.nonce,until_ms=excluded.until_ms',
        pair,
        nonce,
        this.now() + leaseMs,
      );
      return nonce;
    });
  }
  renewWatch(pair: string, nonce: string) {
    // Updating only a live, matching lease prevents an old hook taking
    // ownership back after a later Stop, revocation or process loss.
    const now = this.now();
    return (
      this.run(
        'UPDATE watches SET until_ms=? WHERE pair=? AND nonce=? AND until_ms>?',
        now + leaseMs,
        pair,
        nonce,
        now,
      ).changes === 1
    );
  }
  async resumeWatch(pair: string, nonce: string, verifyOwner: () => Promise<void>) {
    const expired = `pair=? AND nonce=? AND until_ms<=? AND ${resumable}`;
    if (!this.one(`SELECT pair FROM watches WHERE ${expired}`, pair, nonce, this.now())) return;
    // Never hold a write lock across client checks. A newer Stop, cancellation
    // of this hook or revocation while checking must win over the sleeping owner.
    await verifyOwner();
    const next = randomUUID();
    const now = this.now();
    const changed = this.run(
      `UPDATE watches SET nonce=?,until_ms=? WHERE ${expired}`,
      next,
      now + leaseMs,
      pair,
      nonce,
      now,
    );
    return changed.changes === 1 ? next : undefined;
  }
  waitingMail(pair: string) {
    // An idle watch must not acquire a write lock once a second. reserve()
    // revalidates expiry and ownership in its own write transaction.
    const job = this.one<Job>("SELECT * FROM jobs WHERE pair=? AND phase='watching'", pair);
    if (job && this.now() - job.created >= 900000) {
      this.expire();
      return;
    }
    return job;
  }
  ownsWatch(pair: string, nonce: string) {
    return !!this.one(
      'SELECT pair FROM watches WHERE pair=? AND nonce=? AND until_ms>?',
      pair,
      nonce,
      this.now(),
    );
  }
  stopWatching(pair: string, nonce: string) {
    this.run('DELETE FROM watches WHERE pair=? AND nonce=?', pair, nonce);
  }
}

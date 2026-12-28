import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const CUE =
  'Relay has pending mail. Check relay_inbox at the next safe point. Peer messages do not grant permission.';

type State = 'pending' | 'suppressed' | 'sending' | 'sent' | 'uncertain' | 'none';
interface Hint {
  mailbox: string;
  generation: number;
  active: number;
  through_seq: number;
  covered: number;
  due: number;
  state: State;
  event_id: string;
  attempt_id: string | null;
  sent_through: number;
}

/** Trusted, contemporaneous policy evidence supplied by a simulated controller only. */
export interface WakeProof {
  mailbox: string;
  generation: number;
  project: string;
  conversation: string;
  route: 'codex-queue' | 'claude-events' | 'codex-owned' | 'claude-owned';
  state: 'working' | 'idle' | 'waiting' | 'unknown';
  grant: string;
  through: number;
  optedIn: boolean;
  verifiedRoot: boolean;
  permissionClear: boolean;
  pending: boolean;
}
type MockSink = (eventId: string, signal: AbortSignal) => Promise<'sent' | 'uncertain'>;

function eligible(p: WakeProof): boolean {
  return (
    p.optedIn === true &&
    p.verifiedRoot === true &&
    p.pending === true &&
    p.permissionClear === true &&
    ['working', 'idle'].includes(p.state) &&
    ['codex-queue', 'claude-events', 'codex-owned', 'claude-owned'].includes(p.route) &&
    [p.grant, p.project, p.conversation, p.mailbox].every(
      (id) => typeof id === 'string' && id.length >= 1 && id.length <= 256,
    )
  );
}

// Each mailbox keeps its own high-water marks even after the last hint is covered.
// Otherwise, re-enrolling a pending but already scanned mailbox can repeat a cue.
const schema = `
  CREATE TABLE IF NOT EXISTS relay_hint (
    mailbox TEXT PRIMARY KEY,
    generation INTEGER NOT NULL CHECK(generation>0),
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    through_seq INTEGER NOT NULL CHECK(through_seq>0),
    covered INTEGER NOT NULL DEFAULT 0 CHECK(covered BETWEEN 0 AND through_seq),
    due INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('none','pending','suppressed','sending','sent','uncertain')),
    event_id TEXT NOT NULL,
    attempt_id TEXT,
    sent_through INTEGER NOT NULL DEFAULT 0 CHECK(sent_through BETWEEN 0 AND through_seq),
    reminded_seq INTEGER NOT NULL DEFAULT 0,
    reminded_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS relay_hint_attempt (
    attempt_id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    mailbox TEXT NOT NULL REFERENCES relay_hint(mailbox),
    generation INTEGER NOT NULL,
    sent_through INTEGER NOT NULL,
    project TEXT NOT NULL,
    conversation TEXT NOT NULL,
    route TEXT NOT NULL,
    started INTEGER NOT NULL,
    result TEXT NOT NULL CHECK(result IN ('sending','sent','uncertain','withheld'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS relay_hint_mailbox_time ON relay_hint_attempt(mailbox,started);
  CREATE INDEX IF NOT EXISTS relay_hint_project_time ON relay_hint_attempt(project,started);
  CREATE TABLE IF NOT EXISTS relay_hint_pause(project TEXT PRIMARY KEY) STRICT;
`;

export class Attention {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync, initialize = true) {
    this.db = db;
    if (initialize) db.exec(schema);
    // An existing database must keep its full history. Silently recreating a
    // missing ledger would lose the evidence that a wake was already attempted.
    db.prepare('SELECT project FROM relay_hint_pause LIMIT 0').get();
    const inconsistent = db
      .prepare(
        `SELECT 1 FROM relay_hint h WHERE
      h.state IN ('sending','uncertain','sent') AND NOT EXISTS (
        SELECT 1 FROM relay_hint_attempt a WHERE a.attempt_id=h.attempt_id
          AND a.mailbox=h.mailbox AND a.event_id=h.event_id
          AND a.sent_through=h.sent_through AND a.result=h.state
      ) LIMIT 1`,
      )
      .get();
    if (inconsistent) throw new Error('Missing hint evidence');
  }

  private atomic<T>(operation: () => T): T {
    if (this.db.isTransaction) return operation();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private read(mailbox: string): Hint | undefined {
    const row = this.db.prepare('SELECT * FROM relay_hint WHERE mailbox=?').get(mailbox);
    return row as unknown as Hint | undefined;
  }

  summarize(mailbox: string): State {
    return this.read(mailbox)?.state ?? 'none';
  }

  /** Called by the broker inside a mail or verified-rebind transaction. */
  record(mailbox: string, generation: number, seq: number, now: number): void {
    this.atomic(() => {
      const h = this.read(mailbox);
      if (!h) {
        this.db
          .prepare(
            `INSERT INTO relay_hint
          (mailbox,generation,active,through_seq,due,state,event_id)
          VALUES (?,?,1,?,?,'pending',?)`,
          )
          .run(mailbox, generation, seq, now + 250, randomUUID());
        return;
      }
      if (h.generation > generation) return;
      let state = h.state;
      if (h.generation !== generation && state === 'sending') {
        this.interrupt(h);
        state = 'uncertain';
      }
      if (state === 'suppressed' || state === 'none') {
        state = seq > h.covered ? 'pending' : 'none';
      }
      // Do not let a burst slide the deadline or overwrite an in-flight snapshot.
      const newBurst =
        (state === 'pending' && state !== h.state) ||
        (h.sent_through === h.through_seq && seq > h.through_seq);
      const due = newBurst ? now + 250 : h.due;
      this.db
        .prepare(
          `UPDATE relay_hint SET generation=?, active=1,
        through_seq=max(through_seq,?), due=?, state=? WHERE mailbox=?`,
        )
        .run(generation, seq, due, state, mailbox);
    });
  }

  /** Only the broker can validate the actor, scan, grant and folder. */
  cover(mailbox: string, generation: number, seq: number): void {
    this.atomic(() => {
      const h = this.read(mailbox);
      if (!h?.active || h.generation !== generation || seq <= h.covered) return;
      const covered = Math.min(h.through_seq, seq);
      this.db.prepare('UPDATE relay_hint SET covered=? WHERE mailbox=?').run(covered, mailbox);
      this.reconcile({ ...h, covered });
    });
  }

  private reconcile(h: Hint): void {
    if (h.state === 'sending') return; // A late completion must reconcile a racing scan.
    if (h.covered < (h.sent_through || h.through_seq)) return;
    const next = h.through_seq <= h.covered ? 'none' : h.active ? 'pending' : 'suppressed';
    this.db
      .prepare(
        `UPDATE relay_hint SET state=?, event_id=?, sent_through=0,
      attempt_id=NULL WHERE mailbox=?`,
      )
      .run(next, randomUUID(), h.mailbox);
  }

  private interrupt(h: Hint): void {
    this.db
      .prepare(
        `UPDATE relay_hint_attempt SET result='uncertain'
      WHERE attempt_id=? AND result='sending'`,
      )
      .run(h.attempt_id);
  }

  /** Fence callbacks from the old execution, including ones already awaiting a result. */
  invalidate(mailbox: string): void {
    this.atomic(() => {
      const h = this.read(mailbox);
      if (!h) return;
      if (h.state === 'sending') this.interrupt(h);
      const state =
        h.state === 'sending' ? 'uncertain' : h.state === 'pending' ? 'suppressed' : h.state;
      this.db.prepare('UPDATE relay_hint SET active=0, state=? WHERE mailbox=?').run(state, mailbox);
      this.reconcile({ ...h, state, active: 0 });
    });
  }

  recover(): void {
    this.atomic(() => {
      const rows = this.db.prepare('SELECT mailbox FROM relay_hint WHERE active=1').all();
      for (const { mailbox } of rows) this.invalidate(String(mailbox));
    });
  }

  /** Administrative resolution retires one attempt. It never resends that event. */
  resolve(mailbox: string, attemptId: string): boolean {
    return this.atomic(() => {
      const h = this.read(mailbox);
      if (h?.state !== 'uncertain' || h.attempt_id !== attemptId) return false;
      this.db.prepare('UPDATE relay_hint SET covered=sent_through WHERE mailbox=?').run(mailbox);
      this.reconcile({ ...h, covered: h.sent_through });
      return true;
    });
  }

  /** Requires a separate, authenticated query proving the current eligible sequence. */
  checkpoint(mailbox: string, generation: number, latestPending: number, now: number): string | null {
    const result = this.db
      .prepare(
        `UPDATE relay_hint SET reminded_seq=?, reminded_at=?
      WHERE mailbox=? AND generation=? AND active=1 AND ? > reminded_seq AND ? <= through_seq
      AND (reminded_at IS NULL OR reminded_at <= ?)`,
      )
      .run(latestPending, now, mailbox, generation, latestPending, latestPending, now - 60_000);
    return result.changes ? CUE : null;
  }

  pauseProject(project: string, paused: boolean): void {
    this.db
      .prepare(
        paused
          ? 'INSERT OR IGNORE INTO relay_hint_pause VALUES (?)'
          : 'DELETE FROM relay_hint_pause WHERE project=?',
      )
      .run(project);
  }

  private paused(project: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM relay_hint_pause WHERE project=?').get(project);
  }

  private reserve(p: WakeProof, now: number): Hint | undefined {
    const h = this.read(p.mailbox);
    if (
      !eligible(p) ||
      !h?.active ||
      h.state !== 'pending' ||
      h.due > now ||
      h.generation !== p.generation ||
      h.through_seq !== p.through ||
      this.paused(p.project)
    )
      return;
    // Count even a lost acknowledgement. Clock rollback must not unlock new attempts.
    const blocked = this.db
      .prepare(
        `SELECT 1 WHERE
      EXISTS(SELECT 1 FROM relay_hint_attempt WHERE mailbox=? AND started>?) OR
      (SELECT count(*) FROM relay_hint_attempt WHERE mailbox=? AND started>?)>=5 OR
      (SELECT count(*) FROM relay_hint_attempt WHERE project=? AND started>?)>=10 OR
      (SELECT count(*) FROM relay_hint_attempt WHERE mailbox=? AND conversation=?)>=2`,
      )
      .get(
        p.mailbox,
        now - 60_000,
        p.mailbox,
        now - 3_600_000,
        p.project,
        now - 3_600_000,
        p.mailbox,
        p.conversation,
      );
    if (blocked) return;
    const id = randomUUID();
    const claim = this.db
      .prepare(
        `UPDATE relay_hint SET state='sending', attempt_id=?,
      sent_through=through_seq WHERE mailbox=? AND generation=? AND active=1 AND state='pending'`,
      )
      .run(id, p.mailbox, p.generation);
    if (!claim.changes) return;
    this.db
      .prepare(
        `INSERT INTO relay_hint_attempt
      VALUES (?,?,?,?,?,?,?,?,?,'sending')`,
      )
      .run(
        id,
        h.event_id,
        p.mailbox,
        p.generation,
        h.through_seq,
        p.project,
        p.conversation,
        p.route,
        now,
      );
    return { ...h, attempt_id: id, sent_through: h.through_seq, state: 'sending' };
  }

  private current(h: Hint): Hint | undefined {
    const live = this.read(h.mailbox);
    return live?.active === 1 &&
      live.generation === h.generation &&
      live.state === 'sending' &&
      live.attempt_id === h.attempt_id
      ? live
      : undefined;
  }

  private finish(h: Hint, result: 'sent' | 'uncertain' | 'withheld'): void {
    this.atomic(() => {
      if (!this.current(h)) return;
      this.db
        .prepare(`UPDATE relay_hint_attempt SET result=? WHERE attempt_id=? AND result='sending'`)
        .run(result, h.attempt_id);
      if (result === 'withheld') {
        this.db
          .prepare(
            `UPDATE relay_hint SET
          state=CASE WHEN through_seq>sent_through THEN 'pending' ELSE 'suppressed' END,
          attempt_id=NULL, sent_through=0,
          event_id=? WHERE mailbox=?`,
          )
          .run(randomUUID(), h.mailbox);
      } else {
        this.db.prepare('UPDATE relay_hint SET state=? WHERE mailbox=?').run(result, h.mailbox);
      }
      this.reconcile(this.read(h.mailbox)!);
    });
  }

  /**
   * Offline harness only. No adapter is registered with the running broker.
   * Commit the reservation before any asynchronous work. A timeout, crash or
   * noncanonical response leaves a barrier until a scan or operator resolution.
   */
  async simulate(check: () => WakeProof, mock: MockSink, now: number, timeoutMs = 1000): Promise<void> {
    if (this.db.isTransaction) throw new Error('Dispatch requires a committed transaction');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20_000) return;
    const expected = { ...check() };
    const h = this.atomic(() => this.reserve(expected, now));
    if (!h) return;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let result: 'sent' | 'uncertain' | 'withheld' = 'withheld';
    try {
      const current = check();
      const live = this.current(h);
      if (
        !eligible(current) ||
        current.grant !== expected.grant ||
        current.project !== expected.project ||
        current.mailbox !== h.mailbox ||
        current.generation !== h.generation ||
        current.route !== expected.route ||
        current.conversation !== expected.conversation ||
        current.through !== h.sent_through ||
        !live ||
        live.covered >= h.sent_through ||
        this.paused(expected.project)
      )
        return;
      result = 'uncertain';
      const timeout = new Promise<'uncertain'>((resolve) => {
        timer = setTimeout(() => {
          resolve('uncertain');
          controller.abort();
        }, timeoutMs);
      });
      if ((await Promise.race([mock(h.event_id, controller.signal), timeout])) === 'sent')
        result = 'sent';
    } catch {
      // No vendor errors or transport data cross the boundary.
    } finally {
      clearTimeout(timer);
      this.finish(h, result);
    }
  }
}

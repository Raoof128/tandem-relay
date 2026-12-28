import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, statSync } from 'node:fs';
import { randomBytes, hash } from 'node:crypto';
import { Attention } from './attention.js';
import { check, RelayError } from './errors.js';

export const token = () => randomBytes(24).toString('base64url');
export const digest = (parts: unknown[]) => hash('sha256', JSON.stringify(parts));
export const date = (time: number | null) => (time === null ? null : new Date(time).toISOString());
export const DAY = 86_400_000;
export const SCHEMA = 2;
const appId = 0x524c4159;
export type Data = Record<string, unknown>;

function installSchema(db: DatabaseSync) {
  for (const file of ['001-inbox', '002-policy']) {
    db.exec(readFileSync(new URL('../../migrations/' + file + '.sql', import.meta.url), 'utf8'));
  }
  new Attention(db);
}

function manifest(db: DatabaseSync) {
  return JSON.stringify(
    db
      .prepare(
        "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
      )
      .all(),
  );
}

// Compare every constraint, index, view and trigger before allowing writes.
// SQLite integrity_check alone is still green if a protective trigger vanished.
function verifySchema(db: DatabaseSync) {
  const reference = new DatabaseSync(':memory:');
  try {
    installSchema(reference);
    check(manifest(db) === manifest(reference), 'STORE_UNAVAILABLE');
  } finally {
    reference.close();
  }
}

export function openStore(path: string, create = false): DatabaseSync {
  const [major, minor, patch] = process.versions.sqlite!.split('.').map(Number);
  check(major * 1e6 + minor * 1e3 + patch >= 3051003, 'UNSUPPORTED_SQLITE');
  const size = statSync(path).size;
  check(create ? size === 0 : size > 0, 'STORE_UNAVAILABLE');
  const db = new DatabaseSync(path, { timeout: 1500, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    if (create) {
      db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
      installSchema(db);
      db.exec('PRAGMA application_id=' + appId + '; PRAGMA user_version=' + SCHEMA + '; COMMIT');
    }
    check(
      db.prepare('PRAGMA application_id').get()?.application_id === appId &&
        db.prepare('PRAGMA user_version').get()?.user_version === SCHEMA &&
        db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal' &&
        db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
        !db.prepare('PRAGMA foreign_key_check').get() &&
        db.prepare('SELECT id FROM settings WHERE id=1').get(),
      'STORE_UNAVAILABLE',
    );
    verifySchema(db);
    return db;
  } catch {
    db.close();
    throw new RelayError('STORE_UNAVAILABLE');
  }
}

export class Store {
  readonly attention: Attention;
  constructor(
    readonly db: DatabaseSync,
    readonly clock: () => number = Date.now,
  ) {
    this.attention = new Attention(db, false);
    this.atomic(() => {
      this.attention.recover();
      db.exec(`UPDATE mailbox SET lease=0, generation=generation+1, mode='quiet' WHERE mode IN ('online','joining');
        DELETE FROM claim; DELETE FROM cursor; UPDATE settings SET revision=revision+1`);
    });
    this.cleanup();
  }

  protected run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }

  protected one<T = Record<string, string | number>>(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  protected all<T>(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).all(...params) as T[];
  }

  protected atomic<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  protected audit(box: string, event: string, mail: string | null = null) {
    this.run(
      'INSERT INTO audit(at_ms,box,mail_id,event) VALUES(?,?,?,?)',
      this.clock(),
      box,
      mail,
      event,
    );
  }

  cleanup() {
    const now = this.clock();
    this.atomic(() => {
      this.run('DELETE FROM cursor WHERE expires<=?', now);
      this.run('DELETE FROM claim WHERE expires<=?', now);
      this.run(
        'DELETE FROM handle WHERE (used IS NULL AND issued<=?) OR used<=?',
        now - 60000,
        now - 7 * DAY,
      );
      this.run(
        'UPDATE mail SET body=NULL, redacted_at=? WHERE expires<=? AND body IS NOT NULL',
        now,
        now,
      );
      this.run(
        `UPDATE mail SET abandoned=? WHERE decision='accepted' AND outcome IS NULL
        AND abandoned IS NULL AND decided<=?`,
        now,
        now - 30 * DAY,
      );
      this.run('UPDATE mail SET digest=NULL WHERE created<=? AND digest IS NOT NULL', now - 7 * DAY);
      this.run('DELETE FROM event WHERE at_ms<=?', now - 30 * DAY);
      this.run('DELETE FROM audit WHERE at_ms<=?', now - 30 * DAY);
      // A young reply keeps its entire ancestry intact. Delete only complete trees in one statement.
      const cutoff = now - 30 * DAY;
      this.run(
        `DELETE FROM mail WHERE conversation IN (
        SELECT conversation FROM mail GROUP BY conversation
        HAVING max(CASE WHEN decision='accepted' AND outcome IS NULL AND abandoned IS NULL THEN 9223372036854775807
          WHEN decision='deferred' THEN expires ELSE coalesce(abandoned,finished,decided,expires) END)<=?
      )`,
        cutoff,
      );
    });
  }
}

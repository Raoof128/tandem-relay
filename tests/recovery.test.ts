import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backup } from 'node:sqlite';
import { Agent, key, lab } from './lab.js';
import { Relay } from '../src/broker.js';
import { openStore } from '../src/store.js';

const phase = process.argv[2];
if ((phase === 'before' || phase === 'after') && process.env.RELAY_DISPOSABLE === '1') {
  process.umask(0o077);
  const path = join(process.cwd(), 'mail.sqlite');
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const db = openStore(path, true);
  const relay = new Relay(db);
  const { tree } = relay.trust(join(process.cwd(), 'repo'), true);
  const a = new Agent(relay, { tree, role: 'root', profile: 'local', native: 'A', provider: 'codex' });
  const b = new Agent(relay, { tree, role: 'root', profile: 'local', native: 'B', provider: 'claude' });
  a.presence();
  b.presence();
  const target = a.target(b);
  // Interpose only in this test child, without exposing a crash flag in the broker.
  const execute = db.exec.bind(db);
  db.exec = (sql) => {
    if (sql === 'COMMIT' && phase === 'before') process.exit(71);
    execute(sql);
    if (sql === 'COMMIT' && phase === 'after') process.exit(72);
  };
  a.call('send', { target, kind: 'question', key: key(), body: 'boundary' });
  process.exit(73);
}

for (const when of ['before', 'after'])
  test('broker child process exits immediately ' + when + ' COMMIT', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rr-crash-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'repo'));
    const child = spawnSync(process.execPath, [import.meta.filename, when], {
      cwd: root,
      env: { RELAY_DISPOSABLE: '1', HOME: root },
      timeout: 5000,
      stdio: 'ignore',
    });
    assert.equal(child.status, when === 'before' ? 71 : 72);
    const db = openStore(join(root, 'mail.sqlite'));
    try {
      const expected = when === 'after' ? 1 : 0;
      for (const table of ['mail', 'relay_hint', "audit WHERE event='stored'"]) {
        assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get()!.n, expected);
      }
      assert.equal(db.prepare('SELECT count(*) n FROM event').get()!.n, expected * 2);
      const relay = new Relay(db);
      const { tree } = relay.trust(join(root, 'repo'), true);
      const b = new Agent(relay, {
        tree,
        role: 'root',
        profile: 'local',
        native: 'B',
        provider: 'claude',
      });
      b.presence();
      assert.equal(b.inbox().pending_count, expected);
    } finally {
      db.close();
    }
  });

test('SQLITE_FULL rolls back mail, audit and hint before retry', (t) => {
  const { a, b, db } = lab(t);
  const input = { target: a.target(b), body: 'a'.repeat(8192), kind: 'question', key: key() };
  const pages = db.prepare('PRAGMA page_count').get()!.page_count;
  db.exec('PRAGMA max_page_count=' + pages);
  assert.throws(() => a.call('send', input), /database or disk is full/);
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE event='stored'").get()!.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM relay_hint').get()!.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM mail').get()!.n, 0);
  db.exec('PRAGMA max_page_count=10000');
  assert.ok(a.call('send', input).message_id);
});

test('a snapshot restores the same mailbox without restoring old caller authority', async (t) => {
  const { a, b, send, db, path } = lab(t);
  const m = send(a, b);
  const stale = b.proof('inbox');
  const snapshot = path + '-snapshot';
  await backup(db, snapshot);
  const copy = openStore(snapshot);
  try {
    const service = new Relay(copy);
    assert.throws(() => service.call(stale, 'relay_inbox', {}), /IDENTITY_UNVERIFIED/);
    const current = new Agent(service, b.identity);
    current.presence();
    assert.equal(current.inbox().items[0].message_id, m.message_id);
  } finally {
    copy.close();
  }
});

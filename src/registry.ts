import { randomInt } from 'node:crypto';
import { isTool, type ToolCall, type ToolName } from './contract.js';
import { check } from './errors.js';
import { resolveScope, verifyScope, safePath, type Scope } from './scope.js';
import { Store, token } from './store.js';

export type Args<N extends ToolName> = Extract<ToolCall, { name: N }>['args'];
export type Identity = {
  provider: 'codex' | 'claude';
  native: string;
  profile: string;
  tree: string;
  role: 'root';
};
export interface Box {
  id: string;
  scope: string;
  worktree: string;
  provider: 'codex' | 'claude';
  profile: string;
  native_id: string;
  generation: number;
  task_rev: number;
  task: string;
  area: string;
  paths: string;
  activity: string;
  mode: string;
  lease: number;
  verified: number;
}
interface Pending extends Identity {
  nonce: string;
  expires: number;
  approved?: string;
}
interface Binding {
  id: string;
  generation: number;
}
interface Permit extends Binding {
  rev: number;
  name: string;
  expires: number;
}

const validId = (s: string) => /^[a-zA-Z0-9._:-]{1,128}$/.test(s);

export class Registry extends Store {
  // Ephemeral authority is intentionally destroyed on restart. A host flag, PID
  // or vendor _meta field cannot create a binding or issue a permit.
  private readonly pending = new Map<string, Pending>();
  private readonly bindings = new Map<string, Binding>();
  private readonly permits = new Map<string, Permit>();
  protected readonly watchers = new Map<string, () => void>();

  protected wakeWaiters() {
    for (const notify of [...this.watchers.values()]) notify();
  }

  protected settings(scope?: string) {
    if (scope)
      return this.one<{ revision: number; policy: number; paused: number }>(
        'SELECT s.revision+p.revision revision,s.policy+p.policy policy,s.paused FROM settings s,project p WHERE p.id=?',
        scope,
      )!;

    return this.one<{ revision: number; policy: number; paused: number }>('SELECT * FROM settings')!;
  }

  protected changed(scope: string | null, policy = false) {
    if (scope) {
      this.run(
        'UPDATE project SET revision=revision+1,policy=policy+? WHERE id=?',
        Number(policy),
        scope,
      );
      return;
    }

    this.run('UPDATE settings SET revision=revision+1, policy=policy+?', Number(policy));
  }

  protected box(id: string) {
    return this.one<Box>('SELECT * FROM mailbox WHERE id=?', id);
  }

  protected scope(tree: string) {
    const row = this.one<{ evidence: string }>('SELECT evidence FROM tree WHERE id=?', tree);
    check(row, 'NOT_FOUND');
    const scope: Scope = JSON.parse(row.evidence);
    check(verifyScope(scope), 'IDENTITY_UNVERIFIED');
    return scope;
  }

  trust(cwd: string, directory = false, codex = 'local', claude = 'local') {
    check(validId(codex) && validId(claude), 'INVALID_ARGUMENT');
    const evidence = resolveScope(cwd, directory);
    const result = this.atomic(() => {
      this.run(
        'INSERT OR IGNORE INTO project(id,repository,codex,claude) VALUES(?,?,?,?)',
        token(),
        evidence.repository,
        codex,
        claude,
      );
      const scope = this.one<{ id: string }>(
        'SELECT id FROM project WHERE repository=? AND codex=? AND claude=?',
        evidence.repository,
        codex,
        claude,
      )!.id;
      const found = this.one<{ id: string; evidence: string }>(
        'SELECT id,evidence FROM tree WHERE scope=? AND checkout=?',
        scope,
        evidence.checkout,
      );
      const tree = found?.id ?? token();
      if (!found)
        this.run(
          'INSERT INTO tree VALUES(?,?,?,?)',
          tree,
          scope,
          evidence.checkout,
          JSON.stringify(evidence),
        );
      else if (found.evidence !== JSON.stringify(evidence)) {
        this.run('UPDATE tree SET evidence=? WHERE id=?', JSON.stringify(evidence), tree);
        for (const b of this.all<Box>('SELECT * FROM mailbox WHERE worktree=?', tree)) {
          this.fence(b);
          this.run(
            `UPDATE mailbox SET task_rev=task_rev+1, task='', area='', paths='[]',
            mode=CASE WHEN mode IN ('online','offline','joining') THEN 'quiet' ELSE mode END WHERE id=?`,
            b.id,
          );
        }
        this.run('DELETE FROM bridge WHERE first_tree=? OR second_tree=?', tree, tree);
        for (const [key, p] of this.pending) if (p.tree === tree) this.pending.delete(key);
        this.changed(scope, true);
      }
      return { tree, scope };
    });
    this.wakeWaiters();
    return result;
  }

  bridge(a: string, b: string, allow: boolean) {
    const [left, right] = [a, b].sort();
    this.atomic(() => {
      if (allow) {
        this.scope(a);
        this.scope(b);
      }
      check(
        a !== b &&
          this.one('SELECT 1 FROM tree a JOIN tree b ON a.scope=b.scope WHERE a.id=? AND b.id=?', a, b),
        'NOT_FOUND',
      );
      if (allow) this.run('INSERT OR IGNORE INTO bridge VALUES(?,?,?)', left, right, token());
      else this.run('DELETE FROM bridge WHERE first_tree=? AND second_tree=?', left, right);
      this.changed(this.one<{ scope: string }>('SELECT scope FROM tree WHERE id=?', a)!.scope, true);
    });
    this.wakeWaiters();
  }

  protected grant(a: Box, b: Box): string | undefined {
    if (
      a.id === b.id ||
      a.scope !== b.scope ||
      [a.mode, b.mode].some((m) => ['revoked', 'hold', 'refused'].includes(m))
    )
      return;
    if (a.worktree === b.worktree) return a.worktree;
    return this.one<{ grant_id: string }>(
      'SELECT grant_id FROM bridge WHERE first_tree=? AND second_tree=?',
      ...[a.worktree, b.worktree].sort(),
    )?.grant_id;
  }

  private trim() {
    const now = this.clock();
    for (const [k, p] of this.pending) if (p.expires <= now) this.pending.delete(k);
    for (const [k, p] of this.permits) if (p.expires <= now) this.permits.delete(k);
  }

  join(identity: Identity) {
    this.trim();
    check(this.pending.size < 64, 'LIMITED');
    check(
      !this.settings().paused &&
        identity.role === 'root' &&
        validId(identity.native) &&
        ['codex', 'claude'].includes(identity.provider),
      'IDENTITY_UNVERIFIED',
    );
    this.scope(identity.tree);
    const project = this.one<{ codex: string; claude: string }>(
      'SELECT codex,claude FROM project p JOIN tree t ON p.id=t.scope WHERE t.id=?',
      identity.tree,
    );
    check(project && project[identity.provider] === identity.profile, 'IDENTITY_UNVERIFIED');
    const nonce = token();
    let code: string;
    do {
      code = randomInt(10000000, 100000000).toString();
    } while (this.pending.has(code));
    this.pending.set(code, { ...identity, nonce, expires: this.clock() + 120000 });
    return { code, nonce };
  }

  pendingApprovals() {
    this.trim();
    return [...this.pending]
      .filter(([, p]) => !p.approved)
      .map(([code, p]) => ({
        code,
        provider: p.provider,
        profile: p.profile,
        native: p.native,
        tree: p.tree,
      }));
  }

  approve(code: string) {
    this.trim();
    const p = this.pending.get(code);
    check(p && !p.approved && !this.settings().paused, 'IDENTITY_UNVERIFIED');
    const result = this.atomic(() => {
      this.scope(p.tree);
      const scope = this.one<{ scope: string }>('SELECT scope FROM tree WHERE id=?', p.tree)!.scope;
      const old = this.one<Box>(
        'SELECT * FROM mailbox WHERE scope=? AND provider=? AND profile=? AND native_id=?',
        scope,
        p.provider,
        p.profile,
        p.native,
      );
      const now = this.clock();
      const id = old?.id ?? token();
      if (old) {
        check(old.mode !== 'revoked', 'REVOKED');
        check(
          old.worktree === p.tree && old.mode !== 'hold' && old.mode !== 'refused',
          'IDENTITY_UNVERIFIED',
        );
        this.fence(old);
        this.run(
          "UPDATE mailbox SET mode='joining',lease=?,verified=? WHERE id=?",
          now + 45000,
          now,
          id,
        );
      } else {
        this.run(
          `INSERT INTO mailbox(id,scope,worktree,provider,profile,native_id,generation,mode,lease,verified)
          VALUES(?,?,?,?,?,?,1,'joining',?,?)`,
          id,
          scope,
          p.tree,
          p.provider,
          p.profile,
          p.native,
          now + 45000,
          now,
        );
      }
      this.changed(scope);
      this.audit(id, 'approved');
      const box = this.box(id)!;
      return { id, generation: box.generation };
    });
    for (const [key, older] of this.pending) {
      if (
        older !== p &&
        older.native === p.native &&
        older.tree === p.tree &&
        older.provider === p.provider
      )
        this.pending.delete(key);
    }
    p.approved = token();
    this.bindings.set(p.approved, result);
    this.wakeWaiters();
    return { mailbox_id: result.id };
  }

  protected reconcile(_b: Box) {}

  collect(nonce: string) {
    this.trim();
    const record = [...this.pending].find(([, p]) => p.nonce === nonce);
    check(record?.[1].approved, 'IDENTITY_UNVERIFIED');
    const [code, p] = record;
    this.pending.delete(code);
    return p.approved!;
  }

  private cancelAuthority(id: string) {
    for (const [key, b] of this.bindings) if (b.id === id) this.bindings.delete(key);
    for (const [key, p] of this.permits) if (p.id === id) this.permits.delete(key);
  }

  private fence(b: Box) {
    this.cancelAuthority(b.id);
    this.attention.invalidate(b.id);
    this.run('DELETE FROM claim WHERE owner=?', b.id);
    this.run('UPDATE mailbox SET generation=generation+1,lease=0 WHERE id=?', b.id);
  }

  control(id: string, action: 'revoke' | 'hold' | 'release' | 'offline' | 'refuse' | 'disconnect') {
    this.atomic(() => {
      const b = this.box(id);
      check(b && b.mode !== 'revoked', 'NOT_FOUND');
      if (action === 'offline')
        check(b.mode === 'online' && b.lease > this.clock() && b.task, 'INVALID_STATE');
      if (action === 'disconnect') check(b.mode === 'online', 'INVALID_STATE');
      if (action === 'release') check(['hold', 'refused', 'offline'].includes(b.mode), 'INVALID_STATE');
      const mode = {
        revoke: 'revoked',
        hold: 'hold',
        release: 'quiet',
        offline: 'offline',
        refuse: 'refused',
        disconnect: 'quiet',
      }[action];
      this.fence(b);
      this.run('UPDATE mailbox SET mode=? WHERE id=?', mode, id);
      this.changed(b.scope, true);
      this.audit(id, mode);
    });
    const owner = this.box(id)!;
    for (const [key, p] of this.pending)
      if (p.tree === owner.worktree && p.native === owner.native_id && p.provider === owner.provider)
        this.pending.delete(key);
    this.wakeWaiters();
  }

  pause(value: boolean) {
    this.atomic(() => {
      this.run('UPDATE settings SET paused=?', Number(value));
      if (value) {
        for (const b of this.all<Box>("SELECT * FROM mailbox WHERE mode IN ('online','joining')"))
          this.fence(b);
        this.run("UPDATE mailbox SET mode='quiet' WHERE mode IN ('online','joining')");
      }
      this.changed(null, true);
    });
    this.pending.clear();
    this.wakeWaiters();
  }

  protected authorize(binding: Binding, declaring = false) {
    const b = this.box(binding.id);
    check(
      b &&
        b.generation === binding.generation &&
        (b.mode === 'online' || (declaring && b.mode === 'joining')) &&
        b.verified <= this.clock() &&
        b.lease > this.clock() &&
        !this.settings().paused,
      'IDENTITY_UNVERIFIED',
    );
    this.scope(b.worktree);
    return b;
  }

  // Trusted controller only, never reachable from MCP. A grant names one
  // specific tool and task revision even when two calls share a transport.
  issue(bound: string, name: string) {
    this.trim();
    check(this.permits.size < 1024, 'LIMITED');
    const binding = this.bindings.get(bound);
    check(binding && (isTool(name) || name === 'checkpoint'), 'IDENTITY_UNVERIFIED');
    const b = this.authorize(binding, name === 'relay_presence');
    const proof = token();
    this.permits.set(proof, { ...binding, rev: b.task_rev, name, expires: this.clock() + 30000 });
    return proof;
  }

  protected consume(proof: string, name: string) {
    const p = this.permits.get(proof);
    this.permits.delete(proof);
    check(p && p.name === name && p.expires > this.clock(), 'IDENTITY_UNVERIFIED');
    const b = this.authorize(p, name === 'relay_presence');
    check(b.task_rev === p.rev && (b.task || name === 'relay_presence'), 'IDENTITY_UNVERIFIED');
    this.run(
      'UPDATE mailbox SET lease=?,verified=? WHERE id=?',
      this.clock() + 45000,
      this.clock(),
      b.id,
    );
    return b;
  }

  protected presence(b: Box, args: Args<'relay_presence'>) {
    const scope = this.scope(b.worktree);
    const paths = [...new Set((args.paths ?? []).map((path) => safePath(scope, path)))].sort();
    const changed = b.task !== args.task || b.area !== args.area || b.paths !== JSON.stringify(paths);
    const rev = b.task_rev + Number(changed && b.task !== '');
    const activity = args.activity ?? 'working';
    if (changed) {
      this.run('DELETE FROM claim WHERE owner=?', b.id);
      this.attention.invalidate(b.id);
      this.changed(b.scope);
    }
    if (b.mode === 'joining' && !changed) this.changed(b.scope);
    this.run(
      "UPDATE mailbox SET mode='online',task_rev=?, task=?,area=?,paths=?,activity=? WHERE id=?",
      rev,
      args.task,
      args.area,
      JSON.stringify(paths),
      activity,
      b.id,
    );
    if (b.mode === 'joining') this.reconcile(this.box(b.id)!);
    return {
      mailbox_id: b.id,
      scope: b.scope,
      generation: b.generation,
      task_rev: rev,
      activity,
      paths,
      receive_mode: 'checkpoint',
    };
  }

  protected claim(b: Box, args: Args<'relay_claim'>) {
    const scope = this.scope(b.worktree);
    const now = this.clock();
    const paths = [...new Set(args.paths.map((p) => safePath(scope, p)))];
    this.run('DELETE FROM claim WHERE expires<=?', now);
    for (const p of paths) {
      const owner = this.one<{ owner: string }>(
        'SELECT owner FROM claim WHERE tree=? AND path=?',
        b.worktree,
        p,
      )?.owner;
      check(!owner || owner === b.id, 'CONFLICT');
      if (args.op === 'refresh') check(owner === b.id, 'INVALID_STATE');
      if (args.op === 'release')
        this.run('DELETE FROM claim WHERE tree=? AND path=? AND owner=?', b.worktree, p, b.id);
      else this.run('INSERT OR REPLACE INTO claim VALUES(?,?,?,?)', b.worktree, p, b.id, now + 600000);
    }
    this.changed(b.scope);
    return { paths, expires_at: args.op === 'release' ? null : new Date(now + 600000).toISOString() };
  }

  protected saveCursor(b: Box, kind: string, value: unknown) {
    const id = token();
    this.run(
      'INSERT INTO cursor VALUES(?,?,?,?,?,?,?,?)',
      id,
      b.id,
      b.generation,
      b.task_rev,
      this.settings(b.scope).policy,
      kind,
      JSON.stringify(value),
      this.clock() + 300000,
    );
    this.run(
      `DELETE FROM cursor WHERE rowid IN (SELECT rowid FROM cursor WHERE box=? AND kind=?
      ORDER BY rowid DESC LIMIT -1 OFFSET 4096)`,
      b.id,
      kind,
    );
    return id;
  }

  protected resume<T>(b: Box, kind: string, id: string): T {
    const row = this.one<{ value: string }>(
      `SELECT value FROM cursor WHERE token=? AND box=? AND generation=?
      AND task_rev=? AND policy=? AND kind=? AND expires>?`,
      id,
      b.id,
      b.generation,
      b.task_rev,
      this.settings(b.scope).policy,
      kind,
      this.clock(),
    );
    check(row, 'CURSOR_STALE');
    return JSON.parse(row.value);
  }
}

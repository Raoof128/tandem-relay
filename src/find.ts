import { check } from './errors.js';
import { type Args, type Box, Registry } from './registry.js';
import { safePath } from './scope.js';
import { date, token, type Data } from './store.js';
import { IPC_PAYLOAD_BYTES } from './ipc.js';

const fold = (s: string) => s.normalize('NFKC').toLowerCase();
interface Continuation {
  query: Args<'relay_find'>;
  offset: number;
  signature: string;
  revision: number;
}

export class Directory extends Registry {
  protected find(b: Box, request: Args<'relay_find'>) {
    const saved = request.cursor ? this.resume<Continuation>(b, 'find', request.cursor) : undefined;
    const query = saved?.query ?? request;
    if (saved) {
      for (const [key, value] of Object.entries(request)) {
        if (key !== 'cursor') check(value === query[key as keyof typeof query], 'CURSOR_STALE');
      }
    }
    const revision = this.settings(b.scope).revision;
    const provider = query.provider ?? (b.provider === 'codex' ? 'claude' : 'codex');
    const rows = this.all<Box>(
      `SELECT * FROM mailbox WHERE scope=? AND provider=? AND id<>?
      AND task<>'' AND mode<>'revoked' ORDER BY id`,
      b.scope,
      provider,
      b.id,
    );
    const now = this.clock();
    const choices = [];
    let complete = true;
    for (const other of rows) {
      if (query.mailbox_id && other.id !== query.mailbox_id) continue;
      if (query.scope !== 'repo' && other.worktree !== b.worktree) continue;
      const grant = this.grant(b, other);
      if (!grant) continue;
      let scope;
      try {
        scope = this.scope(other.worktree);
      } catch {
        complete = false;
        continue;
      }
      if (query.branch && fold(query.branch) !== fold(scope.branch)) continue;
      if (query.area && fold(query.area) !== fold(other.area)) continue;
      if (
        query.task &&
        !fold(query.task)
          .split(/\s+/)
          .every((part) => fold(other.task).includes(part))
      )
        continue;
      const paths: string[] = JSON.parse(other.paths);
      const path = query.path ? safePath(scope, query.path) : undefined;
      const claimed =
        !!path &&
        !!this.one('SELECT 1 FROM claim WHERE owner=? AND path=? AND expires>?', other.id, path, now);
      if (path && !paths.includes(path) && !claimed) continue;
      const active = other.mode === 'online' && other.lease > now && now >= other.verified;
      const offline = other.mode === 'offline';
      choices.push({ other, active, offline, grant, branch: scope.branch, paths, claimed, path });
    }
    choices.sort((x, y) => Number(y.claimed) - Number(x.claimed));
    const visible = choices.filter((x) => x.active || query.include_disconnected);
    const signature = choices.map((x) => x.other.id + Number(x.active)).join('.');
    if (saved) check(saved.revision === revision && saved.signature === signature, 'CURSOR_STALE');
    const ambiguous = !complete || choices.length > 1;
    const matches: Data[] = [];
    let offset = saved?.offset ?? 0;
    for (; offset < visible.length && matches.length < (query.limit ?? 20); offset++) {
      const { other, active, offline, grant, branch, paths, claimed, path } = visible[offset];
      const exact = !!query.mailbox_id;
      const selectable =
        !ambiguous &&
        (exact || b.worktree === other.worktree) &&
        (active || (exact && offline && query.include_disconnected));
      const preview = path ? [path, ...paths.filter((p) => p !== path)] : paths;
      const row: Data = {
        mailbox_id: other.id,
        provider: other.provider,
        branch,
        worktree: other.worktree,
        task: other.task,
        area: other.area,
        paths: preview.slice(0, 2),
        paths_truncated: preview.length > 2,
        availability: active ? other.activity : offline ? 'offline' : 'disconnected',
        receive_mode: active ? 'checkpoint' : offline ? 'deposit' : 'unavailable',
        last_verified_at: date(other.verified),
        reason: exact
          ? 'exact mailbox'
          : claimed
            ? 'active claim'
            : path
              ? 'declared file'
              : 'declared task',
      };
      if (selectable) row.target = token();
      if (Buffer.byteLength(JSON.stringify([...matches, row])) > IPC_PAYLOAD_BYTES - 512) break;
      if (typeof row.target === 'string') {
        check(
          Number(
            this.one('SELECT count(*) n FROM handle WHERE sender=? AND issued>?', b.id, now - 60000)!.n,
          ) < 1000,
          'LIMITED',
        );
        this.run(
          'INSERT INTO handle VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)',
          row.target,
          b.id,
          other.id,
          b.generation,
          other.generation,
          b.task_rev,
          other.task_rev,
          grant,
          Number(offline),
          exact ? null : revision,
          claimed && path && !paths.includes(path) ? path : null,
          now,
        );
      }
      matches.push(row);
    }
    const next_cursor =
      offset < visible.length
        ? this.saveCursor(b, 'find', { query, offset, signature, revision })
        : null;
    return { matches, ambiguous, discovery_complete: complete, next_cursor };
  }
}

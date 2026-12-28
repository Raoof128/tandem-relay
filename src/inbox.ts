import { check } from './errors.js';
import { Directory } from './find.js';
import { type Args, type Box } from './registry.js';
import { date, DAY, digest, token } from './store.js';

interface Mail {
  id: string;
  seq: number;
  sender: string;
  recipient: string;
  sender_tree: string;
  recipient_tree: string;
  sender_rev: number;
  target_rev: number;
  digest: string | null;
  parent: string | null;
  conversation: string;
  kind: string;
  body: string | null;
  created: number;
  expires: number;
  fetched: number | null;
  decision: string | null;
  decided: number | null;
  outcome: string | null;
  finished: number | null;
  stored_event: number;
  offline: number;
  abandoned: number | null;
}
interface Handle {
  sender: string;
  recipient: string;
  sender_gen: number;
  recipient_gen: number;
  sender_rev: number;
  target_rev: number;
  grant_id: string;
  directory_revision: number | null;
  required_claim: string | null;
  offline: number;
  issued: number;
}
interface Scan {
  folder: string;
  through: number;
  after: number;
  snapshot: string;
}
export function metadata(m: Mail) {
  return {
    message_id: m.id,
    conversation_id: m.conversation,
    sender: m.sender,
    kind: m.kind,
    parent: m.parent,
    stored_at: date(m.created),
    expires_at: date(m.expires),
    fetched_at: date(m.fetched),
    decision: m.decision,
    outcome: m.outcome,
  };
}

export class Inbox extends Directory {
  protected message(b: Box, id: string, onlyRecipient = false) {
    const m = this.one<Mail>('SELECT * FROM eligible WHERE id=?', id);
    check(m && (b.id === m.recipient || (!onlyRecipient && b.id === m.sender)), 'NOT_FOUND');
    if (m.sender_tree !== m.recipient_tree)
      this.scope(b.worktree === m.sender_tree ? m.recipient_tree : m.sender_tree);
    return m;
  }

  private event(m: Mail, kind: string) {
    this.audit(m.recipient, kind, m.id);
    const append = (id: string, rev: number) =>
      Number(
        this.run(
          `INSERT INTO event(box,task_rev,message,parent,event,at_ms)
      VALUES(?,?,?,?,?,?)`,
          id,
          rev,
          m.id,
          m.parent,
          kind,
          this.clock(),
        ).lastInsertRowid,
      );
    append(m.recipient, m.target_rev);
    return append(m.sender, m.sender_rev);
  }

  protected position(b: Box) {
    return Number(
      this.one('SELECT coalesce(max(seq),0) n FROM event WHERE box=? AND task_rev=?', b.id, b.task_rev)!
        .n,
    );
  }

  private stored(b: Box, m: Mail) {
    return {
      message_id: m.id,
      conversation_id: m.conversation,
      parent: m.parent,
      stored_at: date(m.created),
      expires_at: date(m.expires),
      attention: m.offline ? 'deposit' : 'checkpoint',
      event_cursor: this.saveCursor(b, 'event', m.stored_event),
    };
  }

  protected store(b: Box, args: Args<'relay_send'> | Args<'relay_reply'>) {
    const now = this.clock();
    const parent = 'message_id' in args ? this.message(b, args.message_id, true) : undefined;
    if (parent) check(parent.fetched !== null && parent.abandoned === null, 'INVALID_STATE');
    const target = 'target' in args ? args.target : args.offline_target;
    const h = target
      ? this.one<Handle>('SELECT * FROM handle WHERE token=? AND sender=?', target, b.id)
      : undefined;
    if (target) check(h && (!parent || parent.sender === h.recipient), 'STALE_TARGET');
    const recipient = parent?.sender ?? h?.recipient;
    const r = recipient ? this.box(recipient) : undefined;
    check(r, 'STALE_TARGET');
    const grant = this.grant(b, r);
    check(grant, 'NOT_FOUND');
    if (b.worktree !== r.worktree) this.scope(r.worktree);
    const kind = 'kind' in args ? args.kind : 'reply';
    const ttl = 'kind' in args ? (args.ttl_s ?? 86400) : 86400;
    const offline = !!args.allow_offline;
    const fingerprint = digest([
      b.scope,
      b.id,
      b.worktree,
      b.task_rev,
      r.id,
      r.worktree,
      r.task_rev,
      grant,
      kind,
      args.body,
      ttl,
      offline,
      parent?.id ?? null,
    ]);
    const old = this.one<Mail>(
      'SELECT * FROM mail WHERE sender=? AND idem=?',
      b.id,
      digest([b.id, args.key]),
    );
    if (old) {
      check(now - old.created < 7 * DAY && old.digest === fingerprint, 'IDEMPOTENCY_CONFLICT');
      this.message(b, old.id);
      return this.stored(b, old);
    }
    // Never let the durable retry mapping create new deliveries after its 60 s lease.
    if (h) {
      check(
        h.issued <= now &&
          h.issued + 60000 > now &&
          h.grant_id === grant &&
          h.sender_gen === b.generation &&
          h.recipient_gen === r.generation &&
          h.sender_rev === b.task_rev &&
          h.target_rev === r.task_rev &&
          (h.directory_revision === null || h.directory_revision === this.settings(b.scope).revision),
        'STALE_TARGET',
      );
      if (h.required_claim)
        check(
          this.one(
            'SELECT 1 FROM claim WHERE owner=? AND path=? AND expires>?',
            r.id,
            h.required_claim,
            now,
          ),
          'STALE_TARGET',
        );
      check(Boolean(h.offline) === offline, 'UNAVAILABLE');
      this.run('UPDATE handle SET used=? WHERE token=?', now, target!);
    }
    check(
      offline ? r.mode === 'offline' && !!h : r.mode === 'online' && r.lease > now && r.verified <= now,
      'UNAVAILABLE',
    );
    if (parent) {
      check(
        parent.expires > now ||
          (parent.decision === 'accepted' &&
            !parent.outcome &&
            parent.decided !== null &&
            parent.decided + 30 * DAY > now),
        'EXPIRED',
      );
      check(
        Number(this.one('SELECT count(*) n FROM mail WHERE parent=?', parent.id)!.n) < 256,
        'LIMITED',
      );
    }
    check(
      Number(
        this.one('SELECT count(*) n FROM mail WHERE sender=? AND created>?', b.id, now - 60000)!.n,
      ) < 20,
      'LIMITED',
    );
    check(
      Number(
        this.one(
          `SELECT count(*) n FROM eligible WHERE recipient=? AND
      (((decision IS NULL OR decision='deferred') AND expires>?) OR
        (decision='accepted' AND outcome IS NULL AND abandoned IS NULL))`,
          r.id,
          now,
        )!.n,
      ) < 200,
      'LIMITED',
    );
    const id = token();
    this.run(
      `INSERT INTO mail(id,scope,sender,recipient,sender_tree,recipient_tree,grant_id,offline,
      sender_gen,recipient_gen,sender_rev,target_rev,idem,digest,parent,conversation,kind,body,created,expires)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      b.scope,
      b.id,
      r.id,
      b.worktree,
      r.worktree,
      grant,
      Number(offline),
      b.generation,
      r.generation,
      b.task_rev,
      r.task_rev,
      digest([b.id, args.key]),
      fingerprint,
      parent?.id ?? null,
      parent?.conversation ?? id,
      kind,
      args.body,
      now,
      now + ttl * 1000,
    );
    const m = this.message(b, id);
    if (!offline) this.attention.record(r.id, r.generation, m.seq, now);
    m.stored_event = this.event(m, 'stored');
    this.run('UPDATE mail SET stored_event=? WHERE id=?', m.stored_event, id);
    return this.stored(b, m);
  }

  protected read(b: Box, id: string) {
    const m = this.message(b, id, true);
    check(m.body && m.expires > this.clock(), 'EXPIRED');
    if (m.fetched === null) {
      this.run('UPDATE mail SET fetched=? WHERE id=? AND fetched IS NULL', this.clock(), id);
      this.event(m, 'fetched');
    }
    return {
      message_id: id,
      conversation_id: m.conversation,
      untrusted_body: m.body,
      sender: m.sender,
      kind: m.kind,
      stored_at: date(m.created),
    };
  }

  protected status(b: Box, id: string) {
    const m = this.message(b, id);
    const reply_ids = this.all<{ id: string }>(
      'SELECT id FROM eligible WHERE parent=? ORDER BY seq',
      id,
    ).map((x) => x.id);
    return {
      message_id: id,
      expires_at: date(m.expires),
      delivery_expired: m.expires <= this.clock(),
      decision: m.decision,
      outcome: m.outcome,
      fetched_at: date(m.fetched),
      decided_at: date(m.decided),
      completed_at: date(m.finished),
      abandoned_at: date(m.abandoned),
      reply_ids,
      event_cursor: this.saveCursor(b, 'event', this.position(b)),
      attention: m.offline ? 'deposit' : 'checkpoint',
    };
  }

  protected ack(b: Box, args: Args<'relay_ack'>) {
    const m = this.message(b, args.message_id, true);
    const now = this.clock();
    check(m.fetched !== null, 'INVALID_STATE');
    if (args.decision && args.decision !== m.decision) {
      check(now < m.expires, 'EXPIRED');
      check(!m.decision || m.decision === 'deferred', 'INVALID_STATE');
      check(
        this.run(
          `UPDATE mail SET decision=?,decided=? WHERE id=? AND
        (decision IS NULL OR decision='deferred')`,
          args.decision,
          now,
          m.id,
        ).changes === 1,
        'INVALID_STATE',
      );
      this.event(m, args.decision);
    }
    if (args.outcome && args.outcome !== m.outcome) {
      check(m.decision === 'accepted' && !m.outcome && m.decided !== null, 'INVALID_STATE');
      check(m.abandoned === null && m.decided + 30 * DAY > now, 'EXPIRED');
      check(
        this.run(
          "UPDATE mail SET outcome=?,finished=? WHERE id=? AND decision='accepted' AND outcome IS NULL",
          args.outcome,
          now,
          m.id,
        ).changes === 1,
        'INVALID_STATE',
      );
      this.event(m, args.outcome);
    }
    return this.status(b, m.id);
  }

  private pendingRows(b: Box) {
    const rows = this.all<{ seq: number; sender_tree: string }>(
      `SELECT seq,sender_tree FROM eligible
      WHERE recipient=? AND decision IS NULL AND expires>? AND body IS NOT NULL ORDER BY seq`,
      b.id,
      this.clock(),
    );
    for (const tree of new Set(rows.map((m) => m.sender_tree)))
      if (tree !== b.worktree) this.scope(tree);
    return { count: rows.length, latest: rows.at(-1)?.seq ?? 0 };
  }

  protected override reconcile(b: Box) {
    const latest = this.pendingRows(b).latest;
    if (latest) this.attention.record(b.id, b.generation, latest, this.clock());
  }

  protected checkpoint(b: Box) {
    const latest = this.pendingRows(b).latest;
    return latest ? this.attention.checkpoint(b.id, b.generation, latest, this.clock()) : null;
  }

  protected inbox(b: Box, args: Args<'relay_inbox'>) {
    const scan = args.cursor
      ? this.resume<Scan>(b, 'inbox', args.cursor)
      : {
          folder: args.folder ?? 'pending',
          after: 0,
          snapshot: token(),
          through: Number(
            this.one('SELECT coalesce(max(seq),0) n FROM mail WHERE recipient=?', b.id)!.n,
          ),
        };
    check(!args.folder || args.folder === scan.folder, 'CURSOR_STALE');
    const limit = args.limit ?? 10;
    const pending = this.pendingRows(b);
    const filter = {
      pending: 'decision IS NULL AND expires>? AND body IS NOT NULL',
      deferred: "decision='deferred' AND expires>?",
      accepted:
        "decision='accepted' AND outcome IS NULL AND abandoned IS NULL AND decided+2592000000>?",
      history: `(decision IN ('seen','declined') OR outcome IS NOT NULL OR abandoned IS NOT NULL OR
        ((decision IS NULL OR decision='deferred') AND expires<=?))`,
    }[scan.folder];
    check(filter, 'CURSOR_STALE');
    const rows = this.all<Mail>(
      `SELECT * FROM eligible WHERE recipient=? AND seq>? AND seq<=?
      AND (${filter}) ORDER BY seq LIMIT ?`,
      b.id,
      scan.after,
      scan.through,
      this.clock(),
      limit + 1,
    );
    for (const tree of new Set(rows.map((m) => m.sender_tree)))
      if (tree !== b.worktree) this.scope(tree);
    const has_more = rows.length > limit;
    const next_cursor = has_more
      ? this.saveCursor(b, 'inbox', { ...scan, after: rows[limit - 1].seq })
      : null;
    if (!has_more && scan.folder === 'pending' && scan.through > 0) {
      // Even an empty, complete scan can be missing temporarily withheld mail.
      // Never clear an in-flight or uncertain reminder over a hidden sequence.
      const hidden = this.one<{ first: number | null }>(
        `SELECT min(m.seq) first FROM mail m WHERE m.recipient=?
        AND m.seq<=? AND NOT EXISTS(SELECT 1 FROM eligible v WHERE v.id=m.id)
        AND ((m.decision IS NULL AND m.expires>?) OR EXISTS(
          SELECT 1 FROM relay_hint h WHERE h.mailbox=m.recipient AND h.state IN ('uncertain','sending')
          AND m.seq<=h.sent_through AND m.seq>h.covered))`,
        b.id,
        scan.through,
        this.clock(),
      )!.first;
      this.attention.cover(b.id, b.generation, hidden === null ? scan.through : hidden - 1);
    }
    return {
      items: rows.slice(0, limit).map(metadata),
      pending_count: pending.count,
      next_cursor,
      has_more,
      snapshot: scan.snapshot,
    };
  }

  // Operator views are audited separately and never advance the agent's receipt or scan.
  inspect(op: 'inbox' | 'sent' | 'show', id: string) {
    check(!this.settings().paused, 'PAUSED');
    if (op === 'show') {
      const m = this.one<Mail>('SELECT * FROM eligible WHERE id=?', id);
      check(m, 'NOT_FOUND');
      this.scope(m.sender_tree);
      this.scope(m.recipient_tree);
      check(m.body && m.expires > this.clock(), 'EXPIRED');
      this.audit(m.recipient, 'operator_view', id);
      return { ...metadata(m), untrusted_body: m.body };
    }
    const b = this.box(id);
    check(b && !['revoked', 'hold', 'refused'].includes(b.mode), 'NOT_FOUND');
    this.scope(b.worktree);
    const rows = this.all<Mail>(
      op === 'sent'
        ? 'SELECT * FROM eligible WHERE sender=? ORDER BY seq DESC LIMIT 50'
        : 'SELECT * FROM eligible WHERE recipient=? ORDER BY seq DESC LIMIT 50',
      id,
    );
    for (const tree of new Set(rows.flatMap((m) => [m.sender_tree, m.recipient_tree])))
      this.scope(tree);
    return { items: rows.map((m) => ({ ...metadata(m), recipient: m.recipient })) };
  }
}

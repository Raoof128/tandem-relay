import { outputs, parseTool } from './contract.js';
import { Inbox } from './inbox.js';
import { check, RelayError } from './errors.js';
import { type Box } from './registry.js';
import { type Data, date } from './store.js';

export class Relay extends Inbox {
  call(proof: string, name: string, input: unknown): Data {
    const result = this.atomic(() => {
      const b = this.consume(proof, name);
      const call = parseTool(name, input);
      const run = () => {
        switch (call.name) {
          case 'relay_presence':
            return this.presence(b, call.args);
          case 'relay_claim':
            return this.claim(b, call.args);
          case 'relay_find':
            return this.find(b, call.args);
          case 'relay_send':
          case 'relay_reply':
            return this.store(b, call.args);
          case 'relay_read':
            return this.read(b, call.args.message_id);
          case 'relay_status':
            return this.status(b, call.args.message_id);
          case 'relay_ack':
            return this.ack(b, call.args);
          case 'relay_inbox':
            return this.inbox(b, call.args);
          case 'relay_wait':
            throw new RelayError('INVALID_ARGUMENT');
        }
      };
      // Validate even canonicalized paths before the transaction can commit.
      const parsed = outputs[call.name].safeParse(run());
      check(parsed.success, 'INVALID_ARGUMENT');
      return parsed.data;
    });
    this.wakeWaiters();
    return result;
  }

  async wait(proof: string, input: unknown, signal: AbortSignal): Promise<Data> {
    const { b, after, args } = this.atomic(() => {
      const b = this.consume(proof, 'relay_wait');
      const call = parseTool('relay_wait', input);
      check(call.name === 'relay_wait', 'INVALID_ARGUMENT');
      const args = call.args;
      check(!this.watchers.has(b.id), 'LIMITED');
      if (args.message_id) this.message(b, args.message_id);
      const after = args.after ? this.resume<number>(b, 'event', args.after) : this.position(b);
      return { b, after, args };
    });
    const duration = args.timeout_ms ?? 10000;
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.watchers.delete(b.id);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        reject(new RelayError('CANCELLED'));
      };
      const poll = (timeout = false) => {
        try {
          check(!signal.aborted, 'CANCELLED');
          const owner = this.authorize(b);
          check(owner.task_rev === b.task_rev, 'IDENTITY_UNVERIFIED');
          if (args.message_id) this.message(owner, args.message_id);
          const found = this.one<{ seq: number; sender_tree: string; recipient_tree: string }>(
            `SELECT e.seq,m.sender_tree,m.recipient_tree
            FROM event e JOIN eligible m ON m.id=e.message WHERE e.box=? AND e.task_rev=? AND e.seq>?
            AND (? IS NULL OR e.message=? OR e.parent=?) AND e.event<>'fetched'
            ORDER BY e.seq LIMIT 1`,
            b.id,
            b.task_rev,
            after,
            args.message_id ?? null,
            args.message_id ?? null,
            args.message_id ?? null,
          );
          if (!found && !timeout) return;
          if (found && found.sender_tree !== found.recipient_tree) {
            this.scope(found.sender_tree);
            this.scope(found.recipient_tree);
          }
          const event_cursor = this.saveCursor(b, 'event', found?.seq ?? after);
          finish();
          resolve({ timeout: !found, event_cursor });
        } catch (error) {
          finish();
          reject(error);
        }
      };
      const timer = setTimeout(() => poll(true), duration);
      signal.addEventListener('abort', abort, { once: true });
      this.watchers.set(b.id, poll);
      poll(); // Recheck after registering, including events committed before this call.
    });
  }

  reminder(proof: string) {
    return this.atomic(() => {
      const b = this.consume(proof, 'checkpoint');
      return { cue: this.checkpoint(b) };
    });
  }

  sessions() {
    check(!this.settings().paused, 'PAUSED');
    const rows = this.all<Box>('SELECT * FROM mailbox ORDER BY verified DESC LIMIT 50');
    return {
      sessions: rows.map((b) => {
        let status = b.mode === 'online' && b.lease <= this.clock() ? 'disconnected' : b.mode;
        try {
          this.scope(b.worktree);
        } catch {
          status = 'unverified';
        }
        return {
          mailbox_id: b.id,
          provider: b.provider,
          worktree: b.worktree,
          task: b.task,
          task_rev: b.task_rev,
          status,
          last_verified_at: date(b.verified),
          receive_mode:
            status === 'online' ? 'checkpoint' : status === 'offline' ? 'deposit' : 'unavailable',
        };
      }),
    };
  }

  doctor() {
    const settings = this.settings();
    return {
      paused: !!settings.paused,
      wake: 'off',
      mode: 'trusted controller only',
      checkouts: Number(this.one('SELECT count(*) n FROM tree')!.n),
      mailboxes: Number(this.one('SELECT count(*) n FROM mailbox')!.n),
      pending: settings.paused
        ? null
        : Number(
            this.one(
              'SELECT count(*) n FROM eligible WHERE decision IS NULL AND expires>?',
              this.clock(),
            )!.n,
          ),
      retention_days: { body: 7, retry: 7, closed: 30 },
      waiting: this.watchers.size,
    };
  }
}

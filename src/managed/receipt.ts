import { outputs, parseTool, type ToolCall, type ToolName } from '../contract.js';
import { check, RelayError } from '../errors.js';

type Host = 'codex' | 'claude';
type Data = Record<string, unknown>;
type Invoke = () => Promise<Data>;

function permit(condition: unknown): asserts condition {
  check(condition, 'EXCHANGE_DENIED');
}

function verify(condition: unknown): asserts condition {
  check(condition, 'EXCHANGE_INVALID');
}

async function result<N extends ToolName>(name: N, invoke: Invoke) {
  try {
    const parsed = outputs[name].safeParse(await invoke());
    verify(parsed.success);
    return parsed.data as ReturnType<(typeof outputs)[N]['parse']>;
  } catch {
    // Neither provider diagnostics nor schema errors belong in the model's transcript.
    throw new RelayError('EXCHANGE_INVALID');
  }
}

/** Evidence for one question and one linked answer in a fresh, two-host store. */
export class ExchangeReceipt {
  private target?: string;
  private recipient?: string;
  private original?: string;
  private sender?: string;
  private fetched = false;
  private accepted = false;
  private reply?: string;
  private answer?: string;
  private listed = false;
  private read = false;
  private seen = false;
  private done = false;
  private confirmed = false;
  private queue = Promise.resolve();

  constructor(
    private readonly to: Host,
    private readonly question: string,
    private readonly sendKey: string,
    private readonly replyKey: string,
    private readonly expectedAnswer?: string,
  ) {}

  sent() {
    return this.original !== undefined;
  }

  get outcomeDone() {
    return this.done;
  }

  complete() {
    return this.seen && this.confirmed;
  }

  finish() {
    check(this.complete() && this.answer !== undefined, 'EXCHANGE_INCOMPLETE');
    return { untrusted_answer: this.answer };
  }

  async accept(host: Host, request: ToolCall, invoke: Invoke): Promise<Data> {
    permit(host === 'codex' || host === 'claude');
    const call = parseTool(request.name, request.args);
    const receiving = host === this.to;
    // Serialize checks and commits across both hosts so concurrent sends cannot
    // both pass the precondition. A wait must leave the other host free to reply.
    if (call.name === 'relay_wait') {
      const { args } = call;
      permit(!receiving && this.original && (!args.message_id || args.message_id === this.original));
      return result(call.name, invoke);
    }
    const step = this.queue.then(() => this.advance(receiving, call, invoke));
    this.queue = step.then(
      () => undefined,
      () => undefined,
    );
    return step;
  }

  private async advance(receiving: boolean, call: ToolCall, invoke: Invoke): Promise<Data> {
    const { name, args } = call;
    switch (name) {
      case 'relay_find': {
        permit(!receiving && !this.original && (!args.provider || args.provider === this.to));
        const found = await result(name, invoke);
        const [peer] = found.matches;
        verify(
          found.discovery_complete &&
            !found.ambiguous &&
            !found.next_cursor &&
            found.matches.length === 1,
        );
        verify(peer.provider === this.to && peer.target && peer.receive_mode === 'checkpoint');
        verify(!args.mailbox_id || peer.mailbox_id === args.mailbox_id);
        this.recipient = peer.mailbox_id;
        this.target = peer.target;
        return found;
      }
      case 'relay_send': {
        permit(!receiving && !this.original && this.target && args.target === this.target);
        permit(args.kind === 'question' && args.body === this.question && args.key === this.sendKey);
        permit(!args.allow_offline && args.ttl_s === undefined);
        const stored = await result(name, invoke);
        verify(
          stored.attention === 'checkpoint' &&
            !stored.parent &&
            stored.conversation_id === stored.message_id,
        );
        this.original = stored.message_id;
        return stored;
      }
      case 'relay_inbox': {
        permit(receiving || this.sent());
        permit((!args.folder || args.folder === 'pending') && !args.cursor);
        const page = await result(name, invoke);
        const id = receiving ? this.original : this.reply;
        const pending = id && !(receiving ? this.accepted : this.seen);
        verify(!page.has_more && !page.next_cursor && page.pending_count === page.items.length);
        verify(page.items.length === (pending ? 1 : 0));
        if (pending) {
          const [item] = page.items;
          verify(item.message_id === id && item.conversation_id === this.original);
          verify(item.decision === null && item.outcome === null);
          verify(Boolean(item.fetched_at) === (receiving ? this.fetched : this.read));
          if (receiving) {
            verify(item.kind === 'question' && item.parent === null && item.sender !== this.recipient);
            verify(!this.sender || item.sender === this.sender);
            this.sender = item.sender;
          } else {
            verify(
              item.kind === 'reply' && item.parent === this.original && item.sender === this.recipient,
            );
            this.listed = true;
          }
        }
        return page;
      }
      case 'relay_read': {
        permit(
          receiving
            ? this.sender && args.message_id === this.original
            : this.listed && args.message_id === this.reply,
        );
        const read = await result(name, invoke);
        verify(read.message_id === args.message_id && read.conversation_id === this.original);
        verify(read.sender === (receiving ? this.sender : this.recipient));
        verify(read.kind === (receiving ? 'question' : 'reply'));
        verify(read.untrusted_body === (receiving ? this.question : this.answer));
        if (receiving) this.fetched = true;
        else this.read = true;
        return read;
      }
      case 'relay_reply': {
        permit(receiving && this.accepted && !this.reply && args.message_id === this.original);
        permit(!args.allow_offline && args.key === this.replyKey);
        permit(this.expectedAnswer === undefined || args.body === this.expectedAnswer);
        const stored = await result(name, invoke);
        verify(stored.parent === this.original && stored.conversation_id === this.original);
        verify(stored.attention === 'checkpoint' && stored.message_id !== this.original);
        this.reply = stored.message_id;
        this.answer = args.body;
        return stored;
      }
      case 'relay_ack': {
        if (receiving) {
          permit(this.fetched && args.message_id === this.original);
          permit(this.accepted ? this.reply && args.outcome === 'done' : args.decision === 'accepted');
        } else permit(this.read && args.message_id === this.reply && args.decision === 'seen');
        const ack = await result(name, invoke);
        verify(ack.message_id === args.message_id && ack.fetched_at && ack.decided_at);
        verify(!ack.delivery_expired && !ack.abandoned_at && ack.attention === 'checkpoint');
        verify(ack.decision === (receiving ? 'accepted' : 'seen'));
        verify(
          ack.outcome === (args.outcome ?? null) && Boolean(ack.completed_at) === Boolean(args.outcome),
        );
        this.checkLinks(ack.reply_ids, receiving ? this.reply : undefined);
        if (!receiving) this.seen = true;
        else if (args.outcome) this.done = true;
        else this.accepted = true;
        return ack;
      }
      case 'relay_status': {
        permit(!receiving && args.message_id === this.original);
        const status = await result(name, invoke);
        verify(status.message_id === this.original && status.attention === 'checkpoint');
        verify(
          !status.delivery_expired &&
            !status.abandoned_at &&
            Boolean(status.fetched_at) === this.fetched,
        );
        verify(
          status.decision === (this.accepted ? 'accepted' : null) &&
            Boolean(status.decided_at) === this.accepted,
        );
        verify(
          status.outcome === (this.done ? 'done' : null) && Boolean(status.completed_at) === this.done,
        );
        this.checkLinks(status.reply_ids, this.reply);
        this.confirmed = this.done;
        return status;
      }
      default:
        throw new RelayError('EXCHANGE_DENIED');
    }
  }

  private checkLinks(ids: string[], reply?: string) {
    verify(reply ? ids.length === 1 && ids[0] === reply : ids.length === 0);
  }
}

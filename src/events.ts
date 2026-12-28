// This is a push-stream conformance model. It is deliberately never advertised by MCP.
export const EVENT_TYPE = {
  name: 'relay.inbox_pending',
  delivery: ['push'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: {
    type: 'object',
    properties: { pending: { type: 'boolean', const: true } },
    required: ['pending'],
    additionalProperties: false,
  },
} as const;

interface StreamRef {
  mailbox: string;
  connection: string;
  requestId: string | number;
}
interface StreamRequest {
  name: string;
  arguments: Record<string, unknown>;
  heartbeatMs?: number;
  cursor?: string | null;
}
export interface StreamProof extends StreamRef {
  root: string;
  approval: string;
  generation: number;
  protocol: string;
  verified: boolean;
  exclusive: boolean;
  eligibleHost: boolean;
  granted: boolean;
  permissionClear: boolean;
  unattendedResponses: number;
}
interface Subscription extends StreamRef {
  generation: number;
  root: string;
  approval: string;
  heartbeatMs: number;
  last: number;
  emitted: Set<string>;
}

function accepts(ref: StreamRef, p?: StreamProof): p is StreamProof {
  return (
    !!p &&
    !!p.root &&
    !!p.connection &&
    !!p.mailbox &&
    !!p.approval &&
    p.requestId === ref.requestId &&
    p.mailbox === ref.mailbox &&
    p.connection === ref.connection &&
    p.protocol === '2026-07-28' &&
    p.verified === true &&
    p.exclusive === true &&
    p.eligibleHost === true &&
    p.granted === true &&
    p.permissionClear === true &&
    Number.isSafeInteger(p.generation) &&
    p.generation > 0 &&
    Number.isSafeInteger(p.unattendedResponses) &&
    p.unattendedResponses >= 0 &&
    p.unattendedResponses < 20
  );
}

function notification(ref: StreamRef, event: string, payload: Record<string, unknown>) {
  return {
    jsonrpc: '2.0',
    method: 'notifications/events/' + event,
    params: { ...payload, _meta: { 'io.modelcontextprotocol/subscriptionId': ref.requestId } },
  };
}

/**
 * No timers or transport handles. Tests drive heartbeat ticks and supply a
 * trusted owner lookup independently from the tool-call identity channel.
 */
export class PushOnlyEvents {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly lookup: (mailbox: string) => StreamProof | undefined;

  constructor(lookup: (mailbox: string) => StreamProof | undefined) {
    this.lookup = lookup;
  }

  private owner(mailbox: string): StreamProof | undefined {
    try {
      return this.lookup(mailbox);
    } catch {
      return undefined;
    }
  }

  subscribe(ref: StreamRef, request: StreamRequest, now: number) {
    const proof = this.owner(ref.mailbox);
    const requested = request.heartbeatMs ?? 30_000;
    if (
      !accepts(ref, proof) ||
      this.subscriptions.size >= 128 ||
      this.subscriptions.has(ref.mailbox) ||
      !Number.isSafeInteger(requested) ||
      requested <= 0 ||
      !Number.isSafeInteger(now) ||
      Math.abs(now) > 8.64e15 ||
      request.name !== EVENT_TYPE.name ||
      !request.arguments ||
      typeof request.arguments !== 'object' ||
      Array.isArray(request.arguments) ||
      Object.keys(request.arguments).length ||
      !(
        Number.isSafeInteger(ref.requestId) ||
        (typeof ref.requestId === 'string' && /^[\w.:/-]{1,128}$/.test(ref.requestId))
      )
    )
      return null;
    // A single connection cannot silently acquire a second principal.
    for (const stream of this.subscriptions.values()) {
      if (stream.connection === ref.connection) return null;
    }
    const heartbeatMs = Math.max(5_000, Math.min(30_000, requested));
    this.subscriptions.set(ref.mailbox, {
      mailbox: ref.mailbox,
      connection: ref.connection,
      requestId: ref.requestId,
      generation: proof.generation,
      root: proof.root,
      approval: proof.approval,
      heartbeatMs,
      last: now,
      emitted: new Set(),
    });
    // replay:false intentionally ignores supplied cursors.
    return notification(ref, 'active', { cursor: null, truncated: false, heartbeatMs });
  }

  private get(ref: StreamRef) {
    const stream = this.subscriptions.get(ref.mailbox);
    return stream && stream.connection === ref.connection && stream.requestId === ref.requestId
      ? stream
      : undefined;
  }

  private valid(stream: Subscription, now: number): boolean {
    const p = this.owner(stream.mailbox);
    return (
      accepts(stream, p) &&
      p.root === stream.root &&
      p.generation === stream.generation &&
      p.approval === stream.approval &&
      Math.abs(now) <= 8.64e15 &&
      Number.isSafeInteger(now) &&
      now >= stream.last &&
      now - stream.last < 3 * stream.heartbeatMs
    );
  }

  tick(ref: StreamRef, now: number) {
    const stream = this.get(ref);
    if (!stream) return null;
    if (!this.valid(stream, now)) return this.revoke(ref.mailbox);
    if (now - stream.last < stream.heartbeatMs) return null;
    stream.last = now;
    return notification(ref, 'heartbeat', { cursor: null });
  }

  emit(ref: StreamRef, eventId: string, now: number) {
    const stream = this.get(ref);
    if (!stream) return null;
    if (!this.valid(stream, now) || stream.emitted.size >= 20) return this.revoke(ref.mailbox);
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(eventId) || stream.emitted.has(eventId))
      return null;
    stream.emitted.add(eventId);
    stream.last = now;
    return notification(ref, 'event', {
      eventId,
      name: EVENT_TYPE.name,
      timestamp: new Date(now).toISOString(),
      data: { pending: true },
      cursor: null,
    });
  }

  cancel(ref: StreamRef): boolean {
    return !!this.get(ref) && this.subscriptions.delete(ref.mailbox);
  }

  revoke(mailbox: string) {
    const stream = this.subscriptions.get(mailbox);
    if (!stream) return null;
    this.subscriptions.delete(mailbox);
    return notification(stream, 'terminated', { error: { code: -32024, message: 'Forbidden' } });
  }
}

import {
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  parseJSONRPCMessage,
  ProtocolError,
  Server,
  type CallToolResult,
  type JSONRPCMessage,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import {
  descriptions,
  inputs,
  isTool,
  outputs,
  parseTool,
  type ToolCall,
  type ToolName,
} from './contract.js';
import { RelayError } from './errors.js';

type Invoke = (
  call: ToolCall,
  meta: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<Record<string, unknown>>;

const guidance: Record<string, string> = {
  PENDING_APPROVAL: 'Complete enrolment in a trusted operator terminal.',
  IDENTITY_UNVERIFIED: 'Verify the exact session with the operator.',
  SCOPE_UNVERIFIED: 'Verify the approved checkout with the operator.',
  INVALID_ARGUMENT: 'Check the schema, text limits and secret restrictions.',
  INVALID_PATH: 'Use a literal path inside the approved checkout.',
  SIZE_LIMIT: 'Reduce the page or input size.',
  STALE_TARGET: 'Find and confirm the intended peer again.',
  STALE_PARENT: 'The original task changed. Stop this reply.',
  NOT_FOUND: 'Check the reference and current task.',
  UNAVAILABLE: 'Recheck availability before retrying.',
  IDEMPOTENCY_CONFLICT: 'The retry key already identifies a different request. Verify the original.',
  INVALID_STATE: 'Check the current receipt before acting.',
  EXPIRED: 'The delivery deadline passed.',
  LIMITED: 'Pause and check the applicable limit.',
  RATE_LIMITED: 'Pause until the rate limit clears.',
  REVOKED: 'Contact the operator before continuing.',
  PAUSED: 'Wait for the operator to resume delivery.',
  STORE_UNAVAILABLE: 'Check the local broker. Retry only with the original key and unchanged request.',
  CONFLICT: 'Coordinate with the other editor first.',
  CURSOR_STALE: 'Start a new scan.',
  CANCELLED: 'Check status before resuming.',
};

function failure(error: unknown): CallToolResult {
  // No SDK validation diagnostics, raw exception messages or unknown code
  // strings should ever reach model context.
  const code =
    error instanceof RelayError && Object.hasOwn(guidance, error.code)
      ? error.code
      : 'STORE_UNAVAILABLE';
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ code, guidance: guidance[code] }) }],
  };
}

function schema(shape: z.ZodObject): Tool['inputSchema'] {
  const result = z.toJSONSchema(shape, { io: 'input' });
  const properties = z.record(z.string(), z.json()).parse(result.properties);
  return { ...result, properties, type: 'object', additionalProperties: false };
}

const catalogue: Tool[] = (Object.keys(inputs) as ToolName[]).map((name) => ({
  name,
  description: descriptions[name],
  inputSchema: schema(inputs[name]),
  outputSchema: schema(outputs[name]),
}));

function createServer(invoke: Invoke): Server {
  const server = new Server(
    { name: 'tandem-relay', version: '0.5.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler('tools/list', () => ({ tools: catalogue }));
  // Low-level handlers retain per-call vendor metadata on multiplexed connections.
  // The broker must still verify it. The transport itself has no mailbox identity.
  let pending = 0;
  server.setRequestHandler('tools/call', async ({ params }, { mcpReq }) => {
    const { name } = params;
    if (!isTool(name)) throw new ProtocolError(-32602, 'Unknown tool');
    if (pending >= 128) return failure(new RelayError('LIMITED'));
    pending++;
    try {
      const call = parseTool(name, params.arguments ?? {});
      mcpReq.signal.throwIfAborted();
      const result = await invoke(call, mcpReq._meta ?? {}, mcpReq.signal);
      mcpReq.signal.throwIfAborted();
      const parsed = outputs[name].safeParse(result);
      if (!parsed.success) throw new RelayError('STORE_UNAVAILABLE');
      return server.projectCallToolResult(
        {
          content: [{ type: 'text', text: JSON.stringify(parsed.data) }],
          structuredContent: parsed.data,
        },
        catalogue.find((tool) => tool.name === name)?.outputSchema,
      );
    } catch (error) {
      return failure(error);
    } finally {
      pending--;
    }
  });
  return server;
}

const revision = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const versionError = z.object({ supported: z.array(revision), requested: revision });

function redactProtocolError(message: JSONRPCMessage): JSONRPCMessage {
  if (!isJSONRPCErrorResponse(message)) return message;
  const { code } = message.error;
  // A version mismatch must tell the host how to negotiate. Forward only
  // date-shaped versions. No vendor-specific validation details are needed.
  if (code === -32022) {
    const parsed = versionError.safeParse(message.error.data);
    if (parsed.success) {
      return {
        ...message,
        error: { code, message: 'Unsupported protocol version', data: parsed.data },
      };
    }
  }
  return { ...message, error: { code, message: 'MCP request failed' } };
}

// The default SDK stdio reader skips JSON syntax errors. Use the SDK message
// decoder with a bounded newline reader so a malformed request gets a response.
// The host envelope has its own byte budget, separate from the broker IPC frame.
class RelayStdio implements Transport {
  onmessage?: Transport['onmessage'];
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];
  readonly done = Promise.withResolvers<void>();
  private readonly buffer = Buffer.alloc(128 * 1024);
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private length = 0;
  private closed = false;

  async start(): Promise<void> {
    if (process.stdin.destroyed || process.stdin.readableEnded) return this.close();
    process.stdout.on('error', this.close);
    process.stdin.on('error', this.close);
    process.stdin.on('end', this.close);
    process.stdin.on('close', this.close);
    process.stdin.on('data', this.consume);
  }

  close = async (): Promise<void> => {
    if (this.closed) return;
    this.closed = true;
    process.stdin.off('data', this.consume);
    process.stdin.off('error', this.close);
    process.stdin.off('end', this.close);
    process.stdin.off('close', this.close);
    process.stdin.pause();
    // Keep stdout's error listener until pending writes have drained.
    if (process.stdout.writableLength === 0) process.stdout.off('error', this.close);
    else process.stdout.once('drain', () => process.stdout.off('error', this.close));
    this.onclose?.();
    this.done.resolve();
  };

  private consume = (chunk: Buffer): void => {
    let start = 0;
    while (!this.closed && start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (this.length + end - start > this.buffer.length) {
        process.stdin.destroy();
        void this.close();
        return;
      }
      this.length += chunk.copy(this.buffer, this.length, start, end);
      if (newline < 0) return;
      const bytes = this.buffer.subarray(0, this.length);
      this.length = 0;
      start = newline + 1;
      let raw: unknown;
      try {
        raw = JSON.parse(this.decoder.decode(bytes));
      } catch {
        void this.send({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      try {
        const message = parseJSONRPCMessage(raw);
        if (
          isJSONRPCRequest(message) &&
          message.method === 'tools/call' &&
          message.params?.arguments &&
          Object.hasOwn(message.params.arguments, '__proto__')
        ) {
          // The SDK's record parser discards this key. Preserve the fact that
          // the call is invalid so normal argument validation still rejects it.
          message.params.arguments = { invalid: true };
        }
        this.onmessage?.(message);
      } catch {
        void this.send({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid request' } });
      }
    }
  };

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) return;
    // Reject stalled readers instead of accumulating an unbounded stdout queue.
    if (process.stdout.writableLength > 2 * 1024 * 1024) return this.close();
    try {
      process.stdout.write(JSON.stringify(redactProtocolError(message)) + '\n');
    } catch {
      await this.close();
    }
  }
}

export async function serveMcp(invoke: Invoke): Promise<void> {
  const transport = new RelayStdio();
  const handle = serveStdio(() => createServer(invoke), { transport, legacy: 'serve' });
  await transport.done.promise;
  await handle.close();
}

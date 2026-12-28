import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod/v4';
import { parseTool, type ToolCall } from '../contract.js';
import { check } from '../errors.js';

const denied = 'IDENTITY_UNVERIFIED';
const common = z.object({
  pid: z.int().positive(),
  session: z.uuid(),
  ref: z.string().min(1).max(256),
  name: z.string().max(64),
  args: z.unknown(),
});
const hook = common.extend({ cwd: z.string() }).strict();
const request = common.strict();
export type ClientName = 'codex' | 'claude';

// Claude's hook and MCP transport report the same tool-use ID independently.
// Keep only the minimal claim and validated arguments. No path or token from
// the raw hook transcript is forwarded to the model or to the broker.
export function hookClaim(data: unknown, pid: number, session: string | undefined) {
  const raw = z
    .object({
      hook_event_name: z.literal('PreToolUse'),
      session_id: z.uuid(),
      cwd: z.string(),
      tool_name: z.string().startsWith('mcp__tandem__relay_'),
      tool_use_id: z.string().min(1),
      tool_input: z.unknown(),
      mcp_server: z.object({ name: z.literal('tandem'), source: z.literal('dynamic') }),
      agent_id: z.null().optional(),
      agent_type: z.null().optional(),
      teammate_name: z.null().optional(),
      parent_tool_use_id: z.null().optional(),
    })
    .safeParse(data);
  check(raw.success && raw.data.session_id === session, denied);
  const h = raw.data;
  return {
    session,
    pid,
    cwd: h.cwd,
    ref: h.tool_use_id,
    name: h.tool_name.slice('mcp__tandem__'.length),
    args: h.tool_input,
  };
}

export class CallGate {
  private readonly announced = new Map<string, ToolCall>();
  // Match the assistant stream to the independently launched permission hook
  // before the MCP child can exercise the one-shot grant.
  announce(ref: string, name: string, args: unknown) {
    check(
      this.host === 'claude' &&
        this.owner() &&
        ref.length > 0 &&
        ref.length <= 256 &&
        !this.announced.has(ref) &&
        !this.used.has(ref) &&
        this.announced.size < 32,
      denied,
    );
    this.announced.set(ref, parseTool(name, args));
  }
  private readonly grants = new Map<string, { at: number; call: ToolCall }>();
  private readonly used = new Set<string>();
  constructor(
    private readonly cwd: string,
    private readonly host: ClientName,
    private readonly owner: () => { pid: number; session: string } | undefined,
    private readonly clock: () => number = () => performance.now(),
  ) {}
  private validate(data: unknown, isHook: boolean) {
    const owner = this.owner();
    const value = (isHook ? hook : request).safeParse(data);
    check(
      owner && value.success && value.data.pid === owner.pid && value.data.session === owner.session,
      denied,
    );
    const { name, args, ref } = value.data;
    check(!isHook || ('cwd' in value.data && value.data.cwd === this.cwd), denied);
    return { ref, call: parseTool(name, args) };
  }
  grant(data: unknown, source: ClientName) {
    check(this.host === source, denied);
    const { ref, call } = this.validate(data, source === 'claude');
    check(this.used.size < 32 && !this.used.has(ref), denied);
    if (source === 'claude') {
      const expected = this.announced.get(ref);
      this.announced.delete(ref);
      check(expected && isDeepStrictEqual(call, expected), denied);
    }
    this.used.add(ref);
    this.grants.set(ref, { call, at: this.clock() });
  }
  consume(data: unknown) {
    const { ref, call } = this.validate(data, false);
    const permit = this.grants.get(ref);
    this.grants.delete(ref);
    check(permit && this.clock() - permit.at < 15000 && isDeepStrictEqual(call, permit.call), denied);
    return call;
  }
}

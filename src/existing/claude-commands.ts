import { realpathSync } from 'node:fs';
import * as z from 'zod/v4';
import { check } from '../errors.js';
import { inputText } from '../managed/input.js';
import { Queue, destination, textBody } from './queue.js';
import { automatic } from './automatic.js';
import { startWorker, validateLocation } from './delivery.js';

const root = z.object({
  cwd: z.string().min(1).max(4096),
  session_id: z.uuid(),
  agent_id: z.null().optional(),
  agent_type: z.null().optional(),
  parent_tool_use_id: z.null().optional(),
  agent_transcript_path: z.null().optional(),
  teammate_name: z.null().optional(),
  team_name: z.null().optional(),
});

// Do not parse the general UserPromptSubmit stream: it also carries model
// notifications. Only a direct user expansion of this exact personal skill
// may originate a new request, and only the explicit argument is shared.
const submit = root.extend({
  hook_event_name: z.literal('UserPromptExpansion'),
  command_source: z.literal('userSettings'),
  command_name: z.literal('tandem-relay'),
  expansion_type: z.literal('slash_command'),
  prompt_id: z.uuid(),
  command_args: z.string().startsWith('send '),
  prompt: z.string(),
  attachments: z.array(z.unknown()).max(0).optional(),
});
export function directSend(raw: unknown) {
  const s = submit.safeParse(raw);
  if (!s.success || s.data.prompt !== '/tandem-relay ' + s.data.command_args) return null;
  return { key: s.data.prompt_id, question: textBody(s.data.command_args.slice(5)) };
}

export function guardDecision(q: Queue, session: string, cwd: string) {
  const p = q.byRoot('claude', session, cwd);
  if (!automatic(p)) return;
  const j = q.pending(p.id);
  if (!j || destination(j) !== 'claude' || j.phase !== 'notified') return;
  // Never return "allow". This hook can only remove authority while a
  // text response is pending in this one enrolled conversation.
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Tandem Relay is awaiting a text-only response. Do not use tools.',
    },
  };
}
const message = (additionalContext: string) => ({
  hookSpecificOutput: { hookEventName: 'UserPromptExpansion', additionalContext },
});
export async function claudeCommand(guard: boolean) {
  let sending = false;
  try {
    if (process.stdin.isTTY || process.ppid <= 1) return;
    const raw = JSON.parse(await inputText(131072));
    const r = root.parse(raw);
    if (guard ? raw.hook_event_name !== 'PreToolUse' : raw.hook_event_name !== 'UserPromptExpansion')
      return;
    if (process.env.CLAUDE_CODE_SESSION_ID && process.env.CLAUDE_CODE_SESSION_ID !== r.session_id)
      return;
    const cwd = realpathSync(process.cwd());
    if (r.cwd !== cwd) return;
    if (!guard && !(typeof raw.command_args === 'string' && raw.command_args.startsWith('send ')))
      return;
    sending = !guard;
    const q = new Queue();
    try {
      if (guard) return guardDecision(q, r.session_id, cwd);
      const request = directSend(raw);
      check(request, 'INVALID_ARGUMENT');
      const p = q.byRoot('claude', r.session_id, cwd);
      check(automatic(p), 'AUTOMATIC_PAIR_REQUIRED');
      // Keep slow account and process discovery off the synchronous hook.
      // The worker verifies the persisted parent before contacting Codex.
      validateLocation(cwd, p.seal);
      const id = q.enqueue(p.id, 'codex', request.question, request.key, false, process.ppid);
      const job = q.job(id);
      if (job.phase === 'queued') await startWorker(id);
      return message(
        'The enrolled Tandem Relay request is already registered as ' +
          id +
          ' (' +
          job.phase +
          '). Do not run commands or repeat it. Confirm registration briefly, then stop so the answer can arrive.',
      );
    } finally {
      q.close();
    }
  } catch {
    if (sending)
      return message(
        'Tandem Relay could not verify this send. Do not retry or run tools. Report that delivery is unconfirmed.',
      );
    return;
  }
}

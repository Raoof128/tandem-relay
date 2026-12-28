// Test-only trust anchor. No CLI option, environment variable or MCP argument
// can turn the production stdio entry point into this simulated launcher.
import * as z from 'zod/v4';
import { RelayError } from '../src/errors.js';
import { serveMcp } from '../src/mcp.js';
import { invoke } from '../src/service.js';

const permit = z.strictObject({
  provider: z.enum(['codex', 'claude']),
  name: z.string().startsWith('relay_').max(64),
  reference: z.uuid(),
  proof: z.string().min(16).max(256),
});

if (!process.send) throw new Error('Run through the isolated demo');
let next: z.output<typeof permit> | undefined;
process.on('message', (message) => {
  if (message === 'disarm') {
    next = undefined;
    process.send?.('disarmed');
    return;
  }
  const parsed = permit.safeParse(message);
  if (next || !parsed.success) process.exit(1);
  next = parsed.data;
  process.send?.('armed');
});
process.on('disconnect', () => process.exit(0));

await serveMcp(async (call, meta, signal) => {
  // Only one in-flight request per fixture process. Consume even on mismatch.
  const current = next;
  next = undefined;
  const expected = current?.provider === 'codex' ? 'threadId' : 'claudecode/toolUseId';
  const other = expected === 'threadId' ? 'claudecode/toolUseId' : 'threadId';
  if (!current || current.name !== call.name || meta[expected] !== current.reference || other in meta) {
    throw new RelayError('IDENTITY_UNVERIFIED');
  }
  return invoke(current.proof, call, signal);
});

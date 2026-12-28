// Restricted to the integrated test's newly enrolled pair. Production skill
// commands use the same openAction but obtain identity from the calling CLI.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { realpathSync, readFileSync, lstatSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, dirname, basename } from 'node:path';
import * as z from 'zod/v4';
import { Queue } from '../dist/src/existing/queue.js';
import { openAction } from '../dist/src/existing/delivery.js';
const allowed = {
  tandem_receive: z.strictObject({}),
  tandem_answer: z.strictObject({ id: z.uuid(), body: z.string().regex(/^PONG [0-9a-f]{12}$/) }),
  tandem_ack: z.strictObject({ id: z.uuid() }),
};
export async function testCall(cwd, host, session, name, input, signal) {
  if (
    dirname(cwd) !== join(userInfo().homedir, '.local/share/tandem-relay/verification') ||
    !/^open-[a-zA-Z0-9]+$/.test(basename(cwd))
  )
    throw new Error('TEST_SCOPE');
  const file = join(cwd, '.test-pair');
  const st = lstatSync(file);
  if (
    !st.isFile() ||
    st.nlink !== 1 ||
    st.uid !== process.getuid() ||
    st.size !== 36 ||
    (st.mode & 0o777) !== 0o600
  )
    throw new Error('TEST_PAIR');
  if (!Object.hasOwn(allowed, name)) throw new Error('UNEXPECTED_TOOL');
  const args = allowed[name].parse(input);
  const q = new Queue();
  try {
    const pair = q.byRoot(host, z.uuid().parse(session), cwd);
    if (pair.id !== readFileSync(file, 'utf8') || !pair.socket || !pair.watch)
      throw new Error('TEST_PAIR');
    return await openAction(q, pair, host, name.slice('tandem_'.length), args.id, args.body, signal);
  } finally {
    q.close();
  }
}
if (import.meta.main) {
  process.umask(0o077);
  const cwd = realpathSync(process.cwd());
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  const mcp = new McpServer({ name: 'tandem', version: '0.5.0' });
  for (const [name, inputSchema] of Object.entries(allowed)) {
    mcp.registerTool(
      name,
      {
        description: {
          tandem_receive: 'Read a pending test message only.',
          tandem_answer: 'Submit a synthetic PONG answer.',
          tandem_ack: 'Acknowledge a linked reply.',
        }[name],
        inputSchema,
      },
      async (args, ctx) => {
        try {
          const output = await testCall(
            cwd,
            'claude',
            session,
            name,
            args,
            ctx.signal ?? AbortSignal.timeout(25000),
          );
          return { content: [{ type: 'text', text: JSON.stringify(output) }] };
        } catch {
          return { isError: true, content: [{ type: 'text', text: 'TEST_CALL_FAILED' }] };
        }
      },
    );
  }
  serveStdio(() => mcp, { legacy: 'serve' });
}

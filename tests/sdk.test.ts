import { outputs } from '../src/contract.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

test('official v2 client reads the closed catalogue and accepts a structured result', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-fixture.js', import.meta.url))],
    env: { PATH: '/usr/bin:/bin' },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'local-verification', version: '1.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 10);
    assert.ok(
      tools.every(
        (tool) =>
          tool.inputSchema.additionalProperties === false &&
          tool.outputSchema?.additionalProperties === false,
      ),
    );
    const call = await client.callTool({
      name: 'relay_presence',
      arguments: { task: 'roundtrip', area: 'sdk' },
      _meta: { threadId: 'first' },
    });
    assert.equal(outputs.relay_presence.parse(call.structuredContent).mailbox_id, 'mb_a');
  } finally {
    await client.close();
  }
});

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { admin } from '../src/service.js';
import { runDemo, withBroker } from './demo.js';

test(
  'four independent MCP clients exchange mail through a private broker with wakes disabled',
  { timeout: 45_000 },
  async () => {
    const result = await runDemo();
    assert.equal(result.clients, 4);
    assert.equal(result.wrongIdentityDenied, 4);
    assert.deepEqual(result.exchanges, [
      'Codex A → Claude B → Codex A',
      'Claude C → Codex D → Claude C',
    ]);
    assert.equal(result.decoyReadsDenied, 8);
    assert.equal(result.pendingAfterAcknowledgements, 0);
    assert.equal(result.recoveredAfterRestart, 2);
  },
);

test(
  'worktree grants exclude clones and withdrawing a grant permanently quarantines its mail',
  { timeout: 45_000 },
  async () =>
    withBroker(async ({ root, cwd, session }) => {
      const fix = join(root, 'linked fix');
      const clone = join(root, 'unrelated');
      function git(...args: string[]) {
        execFileSync(
          '/usr/bin/git',
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            ...args,
          ],
          {
            cwd: root,
            timeout: 5_000,
            stdio: 'ignore',
            env: {
              HOME: root,
              PATH: '/usr/bin:/bin',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_TERMINAL_PROMPT: '0',
              GIT_ALLOW_PROTOCOL: 'file',
            },
          },
        );
      }
      git('init', '-q', '-b', 'main', cwd);
      git('-C', cwd, 'commit', '-qm', 'Fixture', '--allow-empty');
      git('-C', cwd, 'worktree', 'add', '-q', '-b', 'fix', fix);
      git('clone', '-q', '--no-hardlinks', cwd, clone);
      const [mainTree, fixTree, cloneTree] = await Promise.all(
        [cwd, fix, clone].map(async (path) => {
          const { tree } = await admin({ op: 'trust', cwd: path });
          assert.ok(typeof tree === 'string');
          return tree;
        }),
      );
      const a = session('codex', 'A'),
        b = session('claude', 'B');
      const c = session('claude', 'C', fix),
        d = session('codex', 'D', fix);
      const x = session('claude', 'X', clone);
      await Promise.all([
        a.enroll(mainTree),
        b.enroll(mainTree),
        c.enroll(fixTree),
        d.enroll(fixTree),
        x.enroll(cloneTree),
      ]);
      const bridge = (allow: boolean) => admin({ op: 'bridge', left: mainTree, right: fixTree, allow });
      const repo = { scope: 'repo' };
      assert.deepEqual(
        (await a.call('relay_find', repo)).matches.map((m) => m.mailbox_id),
        [b.mailbox],
      );
      assert.deepEqual(
        (await c.call('relay_find')).matches.map((m) => m.mailbox_id),
        [d.mailbox],
      );
      assert.deepEqual((await x.call('relay_find', repo)).matches, []);
      await bridge(true);
      assert.deepEqual(
        (await a.call('relay_find')).matches.map((m) => m.mailbox_id),
        [b.mailbox],
      );
      const wide = await a.call('relay_find', repo);
      assert.ok(wide.ambiguous && wide.matches.every((m) => !m.target));
      assert.deepEqual(new Set(wide.matches.map((m) => m.mailbox_id)), new Set([b.mailbox, c.mailbox]));
      assert.deepEqual(new Set(wide.matches.map((m) => m.branch)), new Set(['main', 'fix']));
      const exact = await a.call('relay_find', { ...repo, mailbox_id: c.mailbox });
      const target = exact.matches[0].target;
      assert.ok(target);
      const { message_id } = await a.call('relay_send', {
        target,
        body: 'Cross checkout',
        kind: 'update',
        key: randomUUID(),
      });
      assert.equal((await c.call('relay_inbox')).items[0].message_id, message_id);
      for (const decoy of [b, d, x]) await decoy.denied('relay_read', { message_id }, 'NOT_FOUND');
      for (const grant of [false, true]) {
        await bridge(grant);
        assert.equal((await c.call('relay_inbox')).pending_count, 0);
        await c.denied('relay_read', { message_id }, 'NOT_FOUND');
        await a.denied('relay_status', { message_id }, 'NOT_FOUND');
      }
    }),
);

for (const host of ['codex', 'claude']) {
  test(
    'stock ' + host + ' entry rejects unverified calls despite vendor metadata',
    { timeout: 10_000 },
    async (t) => {
      const root = mkdtempSync(join(realpathSync('/tmp'), 'relay-unverified-'));
      const native = randomUUID();
      const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
      const child = spawn(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', cli, 'stdio', '--host', host],
        {
          cwd: root,
          stdio: 'pipe',
          env: {
            HOME: root,
            RELAY_HOME: join(root, 'state'),
            CLAUDE_CODE_SESSION_ID: native,
            CODEX_THREAD_ID: native,
          },
        },
      );
      t.after(() => {
        child.kill();
        rmSync(root, { recursive: true, force: true });
      });
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      let id = 0;
      async function request(method: string, params: object = {}) {
        const _meta = {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'unverified', version: '1' },
          [host === 'codex' ? 'threadId' : 'claudecode/toolUseId']: native,
        };
        child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta } }) + '\n',
        );
        const { value } = await lines.next();
        assert.ok(typeof value === 'string' && !value.includes(native));
        const response = JSON.parse(value);
        assert.equal(response.id, id);
        return response.result;
      }
      assert.equal((await request('tools/list')).tools.length, 10);
      for (const params of [
        { name: 'relay_presence', arguments: { task: 'Auth', area: 'auth' } },
        { name: 'relay_inbox', arguments: {} },
      ]) {
        const denied = await request('tools/call', params);
        assert.equal(denied.isError, true);
        assert.equal(denied.structuredContent, undefined);
        assert.equal(JSON.parse(denied.content[0].text).code, 'IDENTITY_UNVERIFIED');
      }
    },
  );
}

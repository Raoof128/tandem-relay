import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { probe } from '../src/probe.js';

function fake(t: TestContext, response: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay test '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'client');
  writeFileSync(file, '#!/bin/sh\n' + response, { mode: 0o700 });
  return file;
}

test('probe reports missing or relative paths without PATH lookup', () => {
  const r = probe({ codex: '/does-not-exist/relay-probe', claude: './untrusted' });
  assert.equal(r.codex.status, 'unavailable');
  assert.equal(r.claude.status, 'unavailable');
  assert.equal(r.codex.version, null);
  assert.equal(r.claude.agentsHelp, false);
});

test('probe distinguishes old versions without current flags', (t) => {
  const r = probe({
    codex: fake(t, '[ "$1" = --version ] && echo codex-cli 0.55.0'),
    claude: fake(t, '[ "$1" = --version ] && echo "2.0.1 (Claude Code)"'),
  });
  assert.equal(r.codex.version, '0.55.0');
  assert.equal(r.claude.version, '2.0.1');
  assert.equal(r.codex.queueHelp, false);
  assert.equal(r.codex.appServerHelp, false);
  assert.equal(r.claude.agentsHelp, false);
  assert.equal(r.codex.identityVerified, false);
  assert.equal(r.claude.wakeEnabled, false);
});

test('probe uses a fresh private home and reports help without granting identity', (t) => {
  const guard = `
    test -d "$CODEX_HOME" && test -d "$CLAUDE_CONFIG_DIR" || exit 19
    test "$HOME" = "$PWD" && test -z "$RELAY_MOCK_SECRET" || exit 20
  `;
  const codex = fake(
    t,
    guard +
      `
    case "$*" in
      --version) echo 'codex-cli 0.180.0';;
      'queue --help') echo 'codex queue --thread --message --remote unix://PATH';;
      'app-server --help') echo 'codex app-server generate-ts generate-json-schema --listen';;
      *) exit 21;;
    esac
  `,
  );
  const claude = fake(
    t,
    guard +
      `
    case "$*" in
      --version) echo '2.1.358 (Claude Code)';;
      'agents --help') echo 'claude agents --cwd --json';;
      *) exit 21;;
    esac
  `,
  );
  process.env.RELAY_MOCK_SECRET = 'redacted';
  try {
    const r = probe({ codex, claude });
    assert.equal(r.codex.version, '0.180.0');
    assert.equal(r.claude.version, '2.1.358');
    assert.equal(r.codex.queueHelp && r.codex.appServerHelp && r.claude.agentsHelp, true);
    for (const agent of [r.codex, r.claude]) {
      assert.equal(agent.identityVerified, false);
      assert.equal(agent.wakeEnabled, false);
    }
    assert.equal(JSON.stringify(r).includes(codex), false);
  } finally {
    delete process.env.RELAY_MOCK_SECRET;
  }
});

test('probe rejects noisy, failed and oversized output without leaking its text', (t) => {
  const noisy = fake(t, 'echo "codex-cli 0.180.0"; echo SENSITIVE; echo SENSITIVE >&2');
  const failed = fake(t, 'echo "2.1.358 (Claude Code)"; exit 1');
  const large = fake(t, 'head -c 131072 /dev/zero');
  for (const codex of [noisy, large]) {
    const r = probe({ codex, claude: failed });
    assert.equal(r.codex.version, null);
    assert.equal(r.claude.version, null);
    assert.equal(JSON.stringify(r).includes('SENSITIVE'), false);
  }
});

test('App Server probe stops on malformed output or approval requests without reflecting data', (t) => {
  for (const frame of [
    'private-check-value',
    '{"method":"approval","id":9,"params":"private-check-value"}',
  ]) {
    const binary = fake(t, 'read -r request\nprintf "%s\\n" \'' + frame + "'\nread -r reply");
    const r = spawnSync(process.execPath, ['scripts/probe-codex.mjs', binary], {
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 4096,
    });
    assert.equal(r.status, 1);
    assert.equal(r.stderr, '');
    assert.deepEqual(JSON.parse(r.stdout), {
      step: 'initialize',
      identityVerified: false,
      wakeEnabled: false,
    });
  }
});

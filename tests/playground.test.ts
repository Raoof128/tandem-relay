import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('playground keeps custom mail inside the exact simulated exchange', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./playground.js', import.meta.url))],
    {
      input: [
        'A find',
        'A send B Hello from tests',
        'C read 1',
        'B inbox',
        'B read 1',
        'B ack 1 accepted',
        'B reply 1 Hello back',
        'A read 2',
        'B ack 1 done',
        'A status 1',
        'restart',
        'A status 1',
        'quit',
      ].join('\n'),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 15000,
    },
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /B .*Auth/);
  assert.match(result.stdout, /C .*NOT_FOUND/);
  assert.equal(result.stdout.match(/Hello from tests/g)?.length, 1);
  assert.match(result.stdout, /Hello back/);
  assert.ok(result.stdout.split('outcome=done').length >= 3);
  assert.equal(result.stderr, '');
});

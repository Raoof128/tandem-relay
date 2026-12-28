import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { lab, key } from './lab.js';

const samples = 1000;
const committed: number[] = [];
const empty: number[] = [];
function measure(samples: number[], run: () => void) {
  const start = performance.now();
  run();
  samples.push(performance.now() - start);
}
function describe(samples: number[]) {
  const sorted = samples.slice(-1000).sort((a, b) => a - b);
  const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3));
  return { p50_ms: percentile(0.5), p95_ms: percentile(0.95), p99_ms: percentile(0.99) };
}
process.umask(0o077);
const release: (() => void)[] = [];
try {
  const { a, b, relay, tick } = lab({
    after(fn) {
      release.push(() => {
        fn();
      });
    },
  });
  for (let i = 0; i < samples + 50; i++) {
    // Advance only application time so normal send budgets stay in force.
    tick(3100);
    const check = relay.issue(b.bound, 'checkpoint');
    measure(empty, () => assert.equal(relay.reminder(check).cue, null));
    const input = { target: a.target(b), key: key(), kind: 'question', body: 'Check tests only.' };
    const permit = a.proof('send');
    let message_id: unknown;
    measure(committed, () => {
      message_id = relay.call(permit, 'relay_send', input).message_id;
    });
    b.call('read', { message_id });
    b.call('ack', { message_id, decision: 'seen' });
  }
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        arch: process.arch,
        node: process.versions.node,
        sqlite: process.versions.sqlite,
        samples,
        warmup: 50,
        committed_send: describe(committed),
        empty_checkpoint: describe(empty),
        native_dispatch: null,
      },
      null,
      2,
    ),
  );
} finally {
  for (const clean of release) clean();
}

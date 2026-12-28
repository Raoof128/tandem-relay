import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as z from 'zod/v4';
import { loadState, stateDir } from '../src/config.js';
import { parseTool } from '../src/contract.js';
import { admin, invoke } from '../src/service.js';
import { withBroker } from './demo.js';

// Two independent clients, one SQLite writer. Use a barrier so startup time
// cannot serialize the two submissions. Credentials stay in the fork IPC pipe.
async function worker() {
  const batch = once(process, 'message');
  process.send!('ready');
  const { proofs, args } = z
    .strictObject({
      proofs: z.array(z.string().min(16).max(256)).length(50),
      args: z.unknown(),
    })
    .parse((await batch)[0]);
  const tool = parseTool('relay_send', args);
  const start = once(process, 'message');
  process.send!('staged');
  assert.equal((await start)[0], 'start');
  const results = await Promise.all(proofs.map((proof) => invoke(proof, tool)));
  process.send!(results.map((result) => result.message_id));
}

async function submit(cwd: string, proofs: string[], args: object) {
  const signal = AbortSignal.timeout(12_000);
  const workers: ChildProcess[] = [];
  const next = (child: ChildProcess) => once(child, 'message', { signal }).then(([value]) => value);
  try {
    for (let i = 0; i < 2; i++) {
      workers.push(
        fork(new URL(import.meta.url), ['submit'], {
          cwd,
          env: { RELAY_HOME: stateDir(), HOME: cwd },
          execArgv: [],
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        }),
      );
    }
    await Promise.all(
      workers.map(async (child, i) => {
        assert.equal(await next(child), 'ready');
        const staged = next(child);
        child.send({ proofs: proofs.slice(i * 50, (i + 1) * 50), args });
        assert.equal(await staged, 'staged');
      }),
    );
    const responses = Promise.all(workers.map(next));
    for (const child of workers) child.send('start');
    return z
      .array(z.array(z.string().min(1)).length(50))
      .length(2)
      .parse(await responses)
      .flat();
  } finally {
    for (const child of workers) child.kill();
  }
}

if (process.send && process.argv[2] === 'submit') {
  await worker();
} else {
  test(
    'two processes submit 100 identical requests and race conflicting decisions across rebind and restart',
    { timeout: 45_000 },
    async () =>
      withBroker(async ({ cwd, session, restart }) => {
        const { tree } = await admin({ op: 'trust', cwd, directory: true });
        assert.ok(typeof tree === 'string');
        const sender = session('codex', 'sender');
        const recipient = session('claude', 'recipient');
        await Promise.all([sender.enroll(tree), recipient.enroll(tree)]);
        const args = {
          key: randomUUID(),
          kind: 'question',
          target: await sender.target(recipient),
          body: 'Same input',
        };
        const proofs = await Promise.all(
          Array.from({ length: 100 }, () => sender.permit('relay_send')),
        );
        assert.equal(new Set(proofs).size, 100);
        const ids = await submit(cwd, proofs, args);
        assert.equal(ids.length, 100);
        assert.equal(new Set(ids).size, 1);
        const message_id = ids[0];
        assert.equal((await recipient.call('relay_inbox')).pending_count, 1);
        const stale = await sender.permit('relay_send');
        await sender.enroll(tree);
        await assert.rejects(invoke(stale, parseTool('relay_send', args)), {
          code: 'IDENTITY_UNVERIFIED',
        });
        assert.equal((await sender.call('relay_send', args)).message_id, message_id);

        const interrupted = await recipient.permit('relay_inbox');
        await restart();
        await assert.rejects(invoke(interrupted, parseTool('relay_inbox', {})), {
          code: 'IDENTITY_UNVERIFIED',
        });
        await Promise.all([sender.enroll(tree), recipient.enroll(tree)]);
        assert.equal((await sender.call('relay_send', args)).message_id, message_id);
        assert.equal((await recipient.call('relay_read', { message_id })).untrusted_body, args.body);

        const permits = await Promise.all([
          recipient.permit('relay_ack'),
          recipient.permit('relay_ack'),
        ]);
        const decisions = await Promise.allSettled(
          ['accepted', 'declined'].map((decision, i) =>
            invoke(permits[i], parseTool('relay_ack', { message_id, decision })),
          ),
        );
        const wins = decisions.filter((d) => d.status === 'fulfilled');
        const conflicts = decisions.filter((d) => d.status === 'rejected');
        assert.equal(wins.length, 1);
        assert.equal(conflicts.length, 1);
        assert.equal(conflicts[0].reason.code, 'INVALID_STATE');
        const receipt = await sender.call('relay_status', { message_id });
        assert.equal(receipt.decision, wins[0].value.decision);
        const repeat = await recipient.call('relay_ack', { message_id, decision: receipt.decision });
        assert.equal(repeat.decided_at, receipt.decided_at);

        const db = new DatabaseSync(loadState(stateDir()).database, { readOnly: true });
        try {
          assert.equal(db.prepare('SELECT count(*) n FROM mail').get()?.n, 1);
          const events = db
            .prepare('SELECT event FROM audit WHERE mail_id=? ORDER BY seq')
            .all(message_id);
          assert.deepEqual(
            events.map((row) => row.event),
            ['stored', 'fetched', receipt.decision],
          );
          assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
        } finally {
          db.close();
        }
      }),
  );
}

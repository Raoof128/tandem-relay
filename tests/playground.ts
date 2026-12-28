// This controller is confined to a fresh, disposable checkout. All four
// identities are invented. Each command still goes through real stdio and IPC.
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { admin } from '../src/service.js';
import { withBroker } from './demo.js';

const help = `A and D simulate Codex. B and C simulate Claude. All four use the title Auth.
Enter one command per line. Try this exchange.

  A find
  A send B Can you check the tests?
  C read 1
  B inbox
  B read 1
  B ack 1 accepted
  B reply 1 The tests passed.
  A read 2
  B ack 1 done
  A status 1

Use seen, deferred, accepted or declined after reading. Use done, failed or
cancelled after acceptance. Other commands include restart, help and quit.
Use test data only. Closing the playground removes this temporary inbox.`;

try {
  await withBroker(async ({ root, cwd, session, restart }) => {
    const { tree } = await admin({ op: 'trust', cwd, directory: true });
    if (typeof tree !== 'string') throw new Error();
    const clients = new Map(
      ['A', 'B', 'C', 'D'].map((x) => [x, session('AD'.includes(x) ? 'codex' : 'claude', x)]),
    );
    const aliases = new Map<string, string>();
    const ids: string[] = [];
    const number = (id: string) => (ids.includes(id) ? ids.indexOf(id) + 1 : ids.push(id));
    let last = 0;
    async function enroll() {
      await Promise.all(
        [...clients.values()].map(async (client) => {
          await client.enroll(String(tree));
          aliases.set(client.mailbox, client.label);
        }),
      );
      last = performance.now();
    }
    await enroll();
    const input = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: !!process.stdin.isTTY,
      historySize: 0,
    });
    const close = () => input.close();
    input.on('SIGINT', close);
    process.once('SIGTERM', close);
    console.log(help);
    const prompt = () => {
      if (process.stdin.isTTY) input.prompt();
    };
    try {
      prompt();
      for await (const line of input) {
        const [who, op, ref, ...rest] = line.trim().split(/\s+/);
        const alias = who.toUpperCase();
        try {
          if (!who) continue;
          if (who === 'quit' || who === 'exit') break;
          if (who === 'help') {
            console.log(help);
            continue;
          }
          if (who === 'restart') {
            await restart();
            await enroll();
            console.log('Broker restarted. Simulated roots reverified.');
            continue;
          }
          const actor = clients.get(alias);
          if (!actor || Buffer.byteLength(line) > 8500) throw new Error();
          // A human can pause at the prompt longer than a 45 s execution lease.
          if (performance.now() - last > 30000) await enroll();
          const message_id = ids[Number(ref) - 1];
          if (op === 'find') {
            const result = await actor.call('relay_find');
            for (const m of result.matches)
              console.log(aliases.get(m.mailbox_id), m.provider, m.task, m.availability);
          } else if (op === 'inbox') {
            let cursor: string | null = null;
            do {
              const page: ReturnType<typeof import('../src/contract.js').outputs.relay_inbox.parse> =
                await actor.call('relay_inbox', {
                  folder: ref ?? 'pending',
                  cursor: cursor ?? undefined,
                });
              if (!cursor) console.log(alias, 'pending=' + page.pending_count);
              for (const m of page.items)
                console.log(
                  '#' + number(m.message_id),
                  'from',
                  aliases.get(m.sender),
                  m.kind,
                  m.decision ?? 'pending',
                );
              cursor = page.next_cursor;
            } while (cursor);
          } else if (op === 'send' || op === 'reply') {
            const key = randomUUID();
            appendFileSync(join(root, 'keys'), key + '\n', { mode: 0o600, flush: true });
            const body = rest.join(' ');
            const peer = clients.get(ref?.toUpperCase());
            if (op === 'send' && (!peer || peer === actor || peer.provider === actor.provider))
              throw new Error();
            const stored =
              op === 'send'
                ? await actor.call('relay_send', {
                    target: await actor.target(peer!),
                    key,
                    body,
                    kind: 'question',
                  })
                : await actor.call('relay_reply', { message_id, key, body });
            console.log(alias, 'stored #' + number(stored.message_id));
          } else if (op === 'read') {
            const m = await actor.call('relay_read', { message_id });
            console.log(
              alias,
              'untrusted message from',
              aliases.get(m.sender),
              JSON.stringify(m.untrusted_body),
            );
          } else if (op === 'ack' || op === 'status') {
            const action = rest[0];
            const m =
              op === 'status'
                ? await actor.call('relay_status', { message_id })
                : await actor.call('relay_ack', {
                    message_id,
                    ...(['done', 'failed', 'cancelled'].includes(action)
                      ? { outcome: action }
                      : { decision: action }),
                  });
            console.log(
              alias,
              '#' + ref,
              m.fetched_at ? 'fetched' : 'unread',
              'decision=' + (m.decision ?? 'pending'),
              'outcome=' + (m.outcome ?? 'open'),
            );
          } else throw new Error();
        } catch (error) {
          const code = error instanceof Error && / failed ([A-Z_]+)$/.exec(error.message);
          console.log(
            clients.has(alias) ? alias : '?',
            code ? code[1] : 'Check the command with help.',
          );
        } finally {
          prompt();
        }
      }
    } finally {
      process.off('SIGTERM', close);
      input.close();
    }
  });
} catch {
  console.error(
    'Unable to run the isolated playground. Run npm run check to diagnose the local setup.',
  );
  process.exitCode = 1;
}

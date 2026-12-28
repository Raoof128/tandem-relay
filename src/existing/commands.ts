import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import * as z from 'zod/v4';
import { check, RelayError } from '../errors.js';
import { inputText } from '../managed/input.js';
import type { ClientName } from '../managed/gate.js';
import { Queue, textBody, terminal } from './queue.js';
import {
  bind,
  deliver,
  discover,
  startWorker,
  report,
  waitFor,
  watch,
  openAction,
  validateLocation,
} from './delivery.js';
import { watchClaude } from './claude-watch.js';
import { claudeCommand } from './claude-commands.js';
import { verifyExisting } from './verify.js';

const invalid = 'INVALID_ARGUMENT';
const uuid = (v: unknown) => {
  const p = z.uuid().safeParse(v);
  check(p.success, invalid);
  return p.data.toLowerCase();
};
const host = (v: unknown) => {
  check(v === 'codex' || v === 'claude', invalid);
  return v;
};
const here = () => realpathSync.native(process.cwd());
function rootId(h: ClientName) {
  if (h === 'claude') return uuid(process.env.CLAUDE_CODE_SESSION_ID);
  const id = uuid(process.env.CODEX_THREAD_ID);
  if (process.env.CODEX_SESSION_ID) check(uuid(process.env.CODEX_SESSION_ID) === id, 'WRONG_SENDER');
  return id;
}
async function payload() {
  check(!process.stdin.isTTY, 'STDIN_REQUIRED');
  return textBody((await inputText(8194)).replace(/\r?\n$/, ''));
}
function flags(args: string[], keys: string[], toggles: string[] = []) {
  const options: Record<string, { type: 'boolean' | 'string' }> = {};
  for (const key of keys) options[key] = { type: 'string' };
  for (const key of toggles) options[key] = { type: 'boolean' };
  try {
    const { values, tokens } = parseArgs({
      args,
      options,
      strict: true,
      allowPositionals: false,
      tokens: true,
    });
    check(tokens.length === Object.keys(values).length, invalid);
    return values;
  } catch {
    throw new RelayError(invalid);
  }
}
export const existingCommands = [
  'conversations',
  'pairs',
  'pair',
  'unpair',
  'send',
  'receipt',
  'cancel',
  'worker',
  'receive',
  'answer',
  'ack',
  'watch-claude',
  'guard-claude',
  'submit-claude',
  'verify-existing',
  'recover',
];

async function command(q: Queue, cmd: string, args: string[], signal: AbortSignal) {
  switch (cmd) {
    case 'verify-existing':
      flags(args, []);
      return verifyExisting(q, signal);
    case 'conversations':
      flags(args, []);
      return discover(here(), signal);
    case 'pairs':
      flags(args, []);
      return { pairs: q.list(here()) };
    case 'pair': {
      const o = flags(
        args,
        ['codex', 'claude', 'codex-socket'],
        ['watch-claude', 'codex-desktop', 'automatic'],
      );
      const auto = !!o.automatic;
      const desktop = auto || !!o['codex-desktop'];
      check(!(desktop && o['codex-socket'] !== undefined), invalid);
      const selected = desktop ? 'default' : o['codex-socket'];
      const socket =
        selected === 'default'
          ? join(userInfo().homedir, '.codex/app-server-control/app-server-control.sock')
          : typeof selected === 'string'
            ? selected
            : null;
      check(socket === null || socket.startsWith('/'), invalid);
      const pair = await bind(
        q,
        here(),
        uuid(o.codex),
        uuid(o.claude),
        socket,
        auto || !!o['watch-claude'],
        signal,
        desktop,
        auto,
      );
      // The asynchronous Claude Stop hook can be waiting for this exact
      // binding. Distinguish registration from an actually listening session.
      let watchReady = false;
      if (auto) {
        const deadline = Date.now() + 5000;
        for (;;) {
          const row = q.list(here()).find((item) => item.id === pair);
          check(row, 'PAIR_INACTIVE');
          watchReady = typeof row.watch_until === 'number' && row.watch_until > Date.now();
          if (watchReady || Date.now() >= deadline) break;
          await delay(250, undefined, { signal });
        }
      }
      return {
        pair,
        codex: desktop ? 'desktop queue' : socket ? 'open queue' : 'saved',
        claude: auto || o['watch-claude'] ? 'open watcher' : 'saved',
        automatic_text: auto,
        ...(auto ? { watch_ready: watchReady } : {}),
        automatic_wakes: true,
      };
    }
    case 'unpair': {
      const pair = uuid(flags(args, ['pair']).pair);
      q.unpair(pair);
      return { pair, enabled: false };
    }
    case 'send': {
      const o = flags(args, ['pair', 'to', 'key'], ['wait', 'return-here']);
      const to = host(o.to);
      const source = to === 'codex' ? 'claude' : 'codex';
      const p = o.pair === undefined ? q.byRoot(source, rootId(source), here()) : q.get(uuid(o.pair));
      const pair = p.id;
      if (o.pair === undefined) check(p.pin?.startsWith('desktop:auto:'), 'AUTOMATIC_PAIR_REQUIRED');
      check(here() === p.cwd, 'SCOPE_UNVERIFIED');
      validateLocation(p.cwd, p.seal);
      const caller = !!o['return-here'];
      check(!(caller && o.wait), invalid);
      if (caller) check(rootId(source) === p[source], 'WRONG_SENDER');
      for (const [name, env] of [
        ['codex', process.env.CODEX_THREAD_ID],
        ['claude', process.env.CLAUDE_CODE_SESSION_ID],
      ] as const) {
        if (!env) continue;
        check(!o.wait, 'USE_RETURN_HERE');
        check(source === name && p[name] === rootId(name), 'WRONG_SENDER');
        check(caller || (name === 'codex' ? p.socket : p.watch), 'USE_RETURN_HERE');
      }
      const key = typeof o.key === 'string' ? o.key : randomUUID();
      const id = q.enqueue(pair, to, await payload(), key, caller);
      if (q.job(id).phase === 'queued') await startWorker(id);
      const j = o.wait || caller ? await waitFor(q, id, signal) : q.job(id);
      if (terminal(j.phase) && j.phase !== 'done') process.exitCode = 1;
      return { ...report(j), key };
    }
    case 'receipt': {
      const o = flags(args, ['id'], ['wait']),
        id = uuid(o.id);
      const j = o.wait ? await waitFor(q, id, signal) : q.job(id);
      if (terminal(j.phase) && j.phase !== 'done') process.exitCode = 1;
      return report(j);
    }
    case 'recover': {
      const id = uuid(flags(args, ['id']).id);
      check(q.job(id).phase === 'queued', 'ALREADY_DISPATCHED');
      await startWorker(id);
      return report(q.job(id));
    }
    case 'cancel': {
      const id = uuid(flags(args, ['id']).id);
      q.cancel(id);
      return report(q.job(id));
    }
    case 'worker': {
      const id = uuid(flags(args, ['id']).id);
      await deliver(q, id, signal);
      return;
    }
    case 'receive':
    case 'answer':
    case 'ack': {
      const o = flags(args, cmd === 'receive' ? ['host'] : ['host', 'id']);
      const h = host(o.host),
        p = q.byRoot(h, rootId(h), here());
      const answer = cmd === 'answer' ? await payload() : undefined;
      return openAction(q, p, h, cmd, cmd === 'receive' ? undefined : uuid(o.id), answer, signal);
    }
    default:
      throw new RelayError(invalid);
  }
}
export async function existing(cmd: string, args: string[]) {
  if (cmd === 'guard-claude' || cmd === 'submit-claude') {
    check(!args.length, invalid);
    return claudeCommand(cmd === 'guard-claude');
  }
  if (cmd === 'watch-claude') {
    check(!args.length, invalid);
    return watchClaude(async (id, cwd, signal, output) => {
      const q = new Queue();
      try {
        return await watch(q, id, cwd, signal, output);
      } finally {
        q.close();
      }
    });
  }
  const q = new Queue();
  const shutdown = new AbortController();
  const signal = AbortSignal.any([
    shutdown.signal,
    AbortSignal.timeout(cmd === 'verify-existing' ? 720000 : 900000),
  ]);
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    return await command(q, cmd, args, signal);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    q.close();
  }
}

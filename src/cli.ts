#!/usr/bin/env node
import { resolve } from 'node:path';
import { backupState, initState, loadState, lockState, stateDir } from './config.js';
import { RelayError, check } from './errors.js';
import { preview } from './hooks.js';
import { probe } from './probe.js';
import { admin, serve } from './service.js';
import { openStore } from './store.js';

process.umask(0o077);
const usage = `Tandem Relay · classic broker
  init | serve | check | backup | doctor | preview | live-check
  trust <git-path> [--directory] | bridge <tree> <tree> on|off
  pending | approve <code> | sessions | inbox <mailbox> | sent <mailbox> | show <message>
  hold|release|refuse|revoke|offline <mailbox> | pause | resume | wake off
  stdio --host codex|claude  (diagnostics only)
Use tandem-relay verify for a fresh signed-in test. This broker has no wake service.`;

async function main([cmd, ...args]: string[]) {
  const [first, second, third] = args;
  const count = (n: number) => check(args.length === n, 'INVALID_ARGUMENT');
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
      console.log(usage);
      return;
    case 'preview':
      count(0);
      console.log(preview());
      return;
    case 'init': {
      count(0);
      const s = initState(stateDir());
      const release = lockState(s);
      try {
        openStore(s.database, true).close();
      } finally {
        release();
      }
      return {
        created: true,
        notice:
          'Single-user trust boundary. Local messages are stored in plaintext. Host reads may reach model providers.',
      };
    }
    case 'serve':
      count(0);
      await serve();
      return;
    case 'backup':
    case 'check': {
      count(0);
      const s = loadState(stateDir());
      const release = lockState(s);
      try {
        openStore(s.database).close();
        return cmd === 'backup' ? { backup: await backupState(s) } : { integrity: 'ok' };
      } finally {
        release();
      }
    }
    case 'doctor':
    case 'live-check': {
      count(0);
      const hosts = probe();
      let broker: unknown;
      try {
        broker = await admin({ op: 'doctor' });
      } catch (error) {
        broker = error instanceof RelayError ? error.code : 'UNAVAILABLE';
      }
      if (cmd === 'live-check') process.exitCode = 2;
      return {
        ...hosts,
        broker,
        live: 'UNVERIFIED',
        reason: 'Stock stdio cannot attach. Use tandem-relay pair for approved existing sessions.',
      };
    }
    case 'stdio': {
      count(2);
      check(first === '--host' && ['codex', 'claude'].includes(second), 'INVALID_ARGUMENT');
      const { serveMcp } = await import('./mcp.js');
      await serveMcp(async () => {
        throw new RelayError('IDENTITY_UNVERIFIED');
      });
      return;
    }
    case 'trust':
      check(args.length === 1 || (args.length === 2 && second === '--directory'), 'INVALID_ARGUMENT');
      return admin({ op: cmd, cwd: resolve(first), directory: second === '--directory' });
    case 'bridge':
      count(3);
      check(third === 'on' || third === 'off', 'INVALID_ARGUMENT');
      return admin({ op: cmd, left: first, right: second, allow: third === 'on' });
    case 'pending':
    case 'sessions':
      count(0);
      return admin({ op: cmd });
    case 'approve':
      count(1);
      return admin({ op: cmd, code: first });
    case 'show':
    case 'inbox':
    case 'sent':
      count(1);
      return admin({ op: cmd, id: first });
    case 'hold':
    case 'release':
    case 'refuse':
    case 'revoke':
    case 'offline':
      count(1);
      return admin({ op: 'control', mailbox_id: first, action: cmd });
    case 'pause':
    case 'resume':
      count(0);
      return admin({ op: 'pause', value: cmd === 'pause' });
    case 'wake':
      count(1);
      check(first === 'off', 'INVALID_ARGUMENT');
      return { wake: 'off' };
    default:
      throw new RelayError('INVALID_ARGUMENT');
  }
}
try {
  const value = await main(process.argv.slice(2));
  if (value) console.log(JSON.stringify(value, null, 2));
} catch (error) {
  console.error(error instanceof RelayError ? error.code : 'STORE_UNAVAILABLE');
  process.exitCode = 1;
}

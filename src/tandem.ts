#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existing, existingCommands } from './existing/commands.js';
import { inputs } from './contract.js';
import { check, RelayError } from './errors.js';
import { inputText } from './managed/input.js';
import { doctor, exchange } from './managed/exchange.js';

const usage = `Tandem Relay 0.5.0 · supervised Codex and Claude Code handoffs
  doctor                 Check signed-in clients without a model turn
  demo                   Run an offline four-session simulation
  verify [--to TARGET]   Test both directions or one live destination
  ask --to TARGET        Read one question from UTF-8 stdin
  conversations | pairs  List current-folder IDs and enrolled pairs
  pair --codex UUID --claude UUID [--automatic | --codex-desktop | --codex-socket default|PATH] [--watch-claude]
  send [--pair UUID] --to TARGET [--key KEY] [--wait | --return-here] < question.txt
  receipt --id UUID [--wait] | cancel --id UUID | recover --id UUID
  unpair --pair UUID      Revoke both routes
  verify-existing         Live two-way background test in saved test sessions
  receive --host TARGET | answer --host TARGET --id UUID | ack --host TARGET --id UUID
Use --automatic for an opt-in local desktop text pair with the Claude skill armed.
Only an automatic pair can omit --pair when sending from the exact root.
TARGET is claude or codex. Pairing authorizes automatic two-way wakes.
Use saved mode only for closed, idle conversations. Open sessions require
their own cue route or --return-here. Usage limits and charges apply.
Both providers receive questions and answers. Never include credentials.`;

async function main([cmd, ...args]: string[]) {
  if ((!cmd || cmd === 'help' || cmd === '--help') && !args.length) {
    console.log(usage);
    return;
  }
  if (existingCommands.includes(cmd)) return existing(cmd, args);
  if (cmd === 'doctor' && !args.length) return doctor();
  if (cmd === 'demo' && !args.length) {
    const { runDemo } = await import('../tests/demo.js');
    return { simulated: true, ...(await runDemo()) };
  }
  check(cmd === 'verify' || cmd === 'ask', 'INVALID_ARGUMENT');
  const single =
    args[0] === '--to' && args.length === 2 && (args[1] === 'codex' || args[1] === 'claude');
  check(single || (cmd === 'verify' && !args.length), 'INVALID_ARGUMENT');
  const target = args[1] === 'codex' ? 'codex' : 'claude';
  if (cmd === 'ask') {
    check(!process.stdin.isTTY, 'STDIN_REQUIRED');
    const question = inputs.relay_send.shape.body.safeParse(
      (await inputText(8194)).replace(/\r?\n$/, ''),
    );
    check(question.success, 'INVALID_ARGUMENT');
    return exchange(target, question.data);
  }
  for (const to of (single ? [target] : ['claude', 'codex']) as ('codex' | 'claude')[]) {
    const challenge = randomBytes(8).toString('hex');
    console.log(JSON.stringify(await exchange(to, 'PING ' + challenge, 'PONG ' + challenge)));
  }
  return;
}
process.umask(0o077);
main(process.argv.slice(2))
  .then((result) => {
    if (result) console.log(JSON.stringify(result));
  })
  .catch((error) => {
    console.error(
      JSON.stringify({
        error: error instanceof RelayError ? error.code : 'UNAVAILABLE',
        verified: false,
      }),
    );
    process.exitCode = 1;
  });

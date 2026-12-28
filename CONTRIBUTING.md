# Contributing to Tandem Relay

Start with a small example of the behavior you want to change. A failing test, a
short reproduction with synthetic messages, or a documentation correction is a
useful contribution. For a suspected security issue, follow [SECURITY.md](SECURITY.md)
before opening a public issue or pull request.

## Run the local checks

Use Git and Node.js 24.21.0 to match the tested toolchain. Check the SQLite
version bundled with Node.js. The broker requires 3.51.3 or newer.

```sh
node -p "process.version + ' / SQLite ' + process.versions.sqlite"
npm ci --ignore-scripts
npm run check
```

After dependency installation, the standard checks run locally without provider
accounts. They cover formatting, strict TypeScript, implementation tests and
local documentation links. Use `TANDEM_TEST_JOBS=1 npm run check` to reduce
concurrent processes on a busy Mac. The integration tests use temporary directories and
local sockets. Run them on a machine that permits both.

| Task | Command |
| --- | --- |
| Try a simulated round trip | `npm run demo` |
| Check automatic delivery and watch recovery | `npm test -- automatic rearm` |
| Check the desktop adapters | `npm test -- codex-cue claude-watch` |
| Exercise multiple processes and restarts | `npm run test:integration` |
| Check skill discovery with both installed clients and a local test provider | `npm run test:skills` |

`npm test --` accepts one or more filename fragments. The runner selects every
test file matching any fragment and compiles the project before running it.
The skill check is optional and uses isolated profiles. The separate
`npm run skills:install` command changes your personal skill directories.

## Choose a starting point

| Area | Files to inspect |
| --- | --- |
| Pairing, background work and receipts | [Commands](src/existing/commands.ts), [delivery](src/existing/delivery.ts), [queue](src/existing/queue.ts) |
| Desktop messages and acknowledgments | [Text protocol](src/existing/automatic.ts), [Codex queue](src/existing/codex-cue.ts), [Claude watch](src/existing/claude-watch.ts) |
| Session identity and project boundaries | [Registry](src/registry.ts), [scope](src/scope.ts), [broker](src/broker.ts) |
| Skill instructions and installation | [Skills](skills/tandem-relay), [installer](scripts/install-skills.mjs), [installer tests](tests/installer.test.ts) |

For a delivery change, cover the successful exchange and a failure that should
stop it. Useful cases include a replaced watcher, a revoked pair, an unexpected
turn and a retry after a lost acknowledgment. Check that the wrong chat
receives nothing and an uncertain delivery cannot be replayed automatically.
Keep questions and replies as untrusted data throughout the change.

## Decide whether to test live

**Live checks send messages to both providers.** They can consume paid usage,
create saved conversations and leave provider history. Run them only with
authorization for both accounts and dedicated test conversations. Use a
disposable local folder and synthetic data. Review any code that will run with
your signed-in clients first.

`npm run test:live`, `npm run test:existing`, `npm run test:open` and the
[automatic desktop check](docs/automatic.md#reproduce-the-live-check) all
use live accounts. For desktop changes, check both directions and record
whether each reply was acknowledged and the watch rearmed. If a delivery is
uncertain, inspect both test histories before considering another send.
Confirm that test bindings have been removed when finished.

## Open a pull request

1. Keep the change focused. Include a regression test for a bug fix and update
   the relevant guide when a command, permission or recovery step changes.
2. Run `npm run check`. List the checks you ran and any gaps. Distinguish
   simulated exchanges, local client probes and signed-in delivery.
3. Review `git diff --cached` before committing. Exclude local queues, database
   backups, generated builds, personal configuration and raw client logs.
4. Explain the behavior before and after the change. For routing or permission
   changes, describe who can initiate delivery, which data crosses providers
   and what happens when an identity check fails.

Public reports should use invented prompts and short identifiers such as
`<pair>` and `<job>`. Remove account details, access tokens, conversation IDs,
private paths and message contents from every attachment. A sanitized error
code and the last confirmed delivery phase are usually enough to begin.

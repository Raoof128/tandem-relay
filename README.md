# Tandem Relay

[![CI](https://github.com/Raoof128/tandem-relay/actions/workflows/check.yml/badge.svg)](https://github.com/Raoof128/tandem-relay/actions/workflows/check.yml)
[![Release](https://img.shields.io/badge/version-0.5.0-235b54)](CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/Node.js-24-347142)](.nvmrc)

Send a question from an existing **Codex** conversation to **Claude Code**, or the other way around. The answer returns to the original chat with a delivery receipt.

Tandem Relay runs on your Mac. It pairs two exact conversation IDs in one working folder. Both apps keep their usual permissions. You can leave the exchange running in the background while you work elsewhere.

[Desktop setup](docs/automatic.md) · [Command reference](docs/cli.md) · [Troubleshooting](docs/troubleshooting.md) · [Security model](docs/security.md)

## What a round trip looks like

| Step | In Claude Desktop | In Codex |
| --- | --- | --- |
| Ask | Type `/tandem-relay send What is a retry key?` | The paired conversation wakes. |
| Answer | The original chat waits in the background. | Codex answers the question in plain text. |
| Confirm | Claude shows the answer and acknowledges it. | The exchange ends. |

Start from Codex with `$tandem-relay Send this to Claude in the background and finish this turn. What is a retry key?`

The automatic route uses text for both receiving turns. The [live desktop checks](docs/automatic.md#what-passed) completed in both directions without approval clicks. Claude stayed in Manual mode. Starting a send inside Codex uses one local command subject to that thread’s shell policy. The terminal can also start either direction.

> [!IMPORTANT]
> Pair only trusted conversations. Both providers can receive the question and answer, retain them in history and charge for usage. The local queue stores plaintext. A verified receipt confirms delivery. Check the answer before relying on it.

## Install from source

Use Git and Node.js **24.21.0** with bundled SQLite **3.51.3 or newer**. The offline demo works without provider accounts.

```sh
git clone https://github.com/Raoof128/tandem-relay.git
cd tandem-relay
node -p "process.version + ' / SQLite ' + process.versions.sqlite"
npm ci --ignore-scripts
npm run check
npm run demo
```

For live desktop delivery, use a local Codex thread and **Code → Local** in Claude Desktop. The launcher currently checks for Codex CLI **0.180.0** and Claude Code **2.1.358**. Both must be signed in. Regular Claude Chat, Cowork and remote environments are outside the tested route.

Review the [two skills](skills/tandem-relay/) and [installer](scripts/install-skills.mjs). Install them under your personal account.

```sh
npm run test:skills
npm run skills:install
TANDEM="$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js"
node "$TANDEM" doctor
```

The installer verifies existing files, backs up recognized older skills and installs a private runtime. It does not change global command approvals or add a service at login. If a client cached an older skill list, reopen the client before pairing.

## Pair two desktop conversations

1. Open both conversations in the same project root. In a terminal in that folder, run `node "$TANDEM" conversations`. Confirm both complete IDs. Set `CODEX_ID` and `CLAUDE_ID` to them.
2. In the selected Claude Code conversation, type `/tandem-relay prepare`. Wait for `TANDEM_READY`.
3. Within five minutes, run the following in the terminal.

```sh
node "$TANDEM" pair --automatic --codex "$CODEX_ID" --claude "$CLAUDE_ID"
node "$TANDEM" pairs
```

Save the returned pair UUID as `PAIR`. Check for `watch_ready: true`. The listener renews while idle and rearms after delivery. The five-minute window applies only to initial setup. Keep the apps running. Reload the Claude skill after a session restart.

Use the in-app examples above or send one question from the terminal. Set `JOB` to the UUID returned by `send`.

```sh
printf '%s\n' 'What is a retry key?' | node "$TANDEM" send --pair "$PAIR" --to claude
node "$TANDEM" receipt --id "$JOB" --wait
```

For the reverse direction, use `--to codex`. A completed desktop receipt has `phase` set to `done` and `verified` set to `true`. For an uncertain delivery, [check both histories](docs/troubleshooting.md) before considering another send. To stop both directions, run `node "$TANDEM" unpair --pair "$PAIR"`.

## Documentation

| Goal | Guide |
| --- | --- |
| Test without signing in | [Offline demo and playground](docs/offline.md) |
| Use two existing desktop chats | [Automatic pairing, limits and live evidence](docs/automatic.md) |
| Work with saved conversations or open CLIs | [Other delivery routes](docs/existing.md) |
| Inspect messages, recover a job or stop delivery | [CLI reference](docs/cli.md) · [Troubleshooting](docs/troubleshooting.md) |
| Review identity, data storage and permissions | [Architecture](docs/architecture.md) · [Security model](docs/security.md) |
| Check client versions and release history | [Compatibility](docs/compatibility.md) · [Changelog](CHANGELOG.md) |
| Contribute a fix or report a vulnerability | [Contributing](CONTRIBUTING.md) · [Private reports](SECURITY.md) |

See the [documentation index](docs/README.md) for test records, design decisions and earlier implementations.

Tandem Relay is an independent project. It is unaffiliated with OpenAI and Anthropic.

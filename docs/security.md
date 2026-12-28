# Security model

This guide covers Tandem Relay 0.5.0 and the queue for existing conversations. See the [security policy](../SECURITY.md) to report a problem.

## Decide whether to pair

Use a trusted personal OS account, a private local filesystem and two conversations you control in the same project root. Confirm both full conversation IDs and the accounts currently signed in. A local account check cannot prove who owned a saved conversation in the past.

Pairing authorizes background turns in both directions until you revoke it. Both providers may process and retain the question and answer, and both accounts may incur usage. The relay sends selected text. Each model still has access to its own conversation context and may include details from that context in a reply. Choose separate, low-privilege chats if either history contains sensitive information.

**The local OS account is the trust boundary.** Software running with your full user privileges can read local state, invoke the launcher or alter the installation. Use separate OS accounts for mutually untrusted users. Keep the queue outside shared folders, repositories and synced directories.

## What the automatic route checks

| Risk | Checks and remaining limits |
| --- | --- |
| Wrong conversation | Pairing binds exact IDs, the project root, local account profiles and the Codex endpoint. Delivery checks the binding again. A matching title or a process ID alone is insufficient. |
| Unintended forwarding | The Claude send hook accepts an explicit personal skill command in the paired root. The worker checks the originating process before forwarding. The Codex sender uses a local command under the thread's ordinary shell permissions. |
| Instructions in a message | The relay quotes peer text as data and requests a text-only response. Claude's guard can deny tools while a reply is pending. Codex rejects turns with tools or extra user input as receipts. A rejected result cannot undo an action that already ran. |
| Wrong or stale reply | Each delivery leg has its own attempt ID. The worker matches the Codex submission and completed turn or the Claude hook response. The final acknowledgment must match the returned answer. A verified receipt establishes delivery only. |
| Duplicate sends or loops | Each pair permits one pending exchange. Each job reserves at most one question and one return leg. Retry keys identify duplicate submissions. A receipt ends the exchange. An uncertain delivery never triggers an automatic replay. |
| Stale listener | A Claude watch renews its lease while idle. After sleep, the original hook must verify ownership again before replacing its own expired lease. A newer listener or revocation takes precedence. |

These checks do not sandbox desktop clients. Keep their ordinary approval controls in place. Never treat a peer's message as permission to run commands, change files, grant access or share secrets. Review any action separately.

The [message validator](../src/contract.ts) limits each body to 8,192 UTF-8 bytes and rejects some credential patterns and control characters. It can miss secrets. Review text before submission and keep credentials, private keys, personal data and unrelated project details out of messages.

## Local data and retention

The [delivery queue](../src/existing/queue.ts) stores plaintext in `~/.local/share/tandem-relay/delivery/queue.sqlite`. The [filesystem checks](../src/config.ts) require an owner-only directory and database file. Anyone with equivalent account access can still read the contents.

| Data | Lifetime |
| --- | --- |
| Active delivery | Expires after 15 minutes. A running attempt that expires becomes uncertain. |
| Questions and answers | Opening the queue clears bodies from jobs at least one day old. Unpairing clears unfinished bodies for that pair. |
| Job and attempt metadata | Opening the queue removes records older than 30 days. The originating Claude process ID is removed with its job. |
| Pair metadata | Conversation IDs, project location, profile fingerprints and routing details can remain after unpairing. Revocation disables the binding. |

Cleanup runs when the queue opens, so an unused installation can retain data longer. These rules do not cover client histories, queued native prompts, provider records, backups or the separate MCP broker. Treat terminal output and receipts as sensitive too.

## Stop delivery

Run the installed launcher from the shared project folder. Use the pair UUID shown by `pairs` and the job UUID returned by `send`.

```sh
TANDEM="$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js"
node "$TANDEM" pairs

# Stop an unfinished job while keeping the pair.
node "$TANDEM" cancel --id "$JOB"

# Disable both directions and remove the watch.
node "$TANDEM" unpair --pair "$PAIR"
node "$TANDEM" pairs
```

For an incident, unpair immediately. Cancellation and revocation cannot withdraw text already submitted to a client. If a receipt is `uncertain`, check both histories before initiating any new exchange. Use `recover` only for a job still in `queued`. See [delivery states](existing.md#inspect-and-stop).

## Upgrade and removal

Review the [installer](../scripts/install-skills.mjs) and both [skill definitions](../skills/tandem-relay/) before installing. The installer backs up recognized, unmodified older skills and stops on unexpected changes. It preserves older runtimes. Verify the new version with `doctor` and review `pairs` in each project. Switching an existing pair to [automatic mode](automatic.md) requires an explicit new binding.

Before removing the installation, revoke pairs in every project and let active workers exit. Move the personal skill directories `~/.agents/skills/tandem-relay` and `~/.claude/skills/tandem-relay` outside the clients' skill search paths, then restart both clients. Review the versioned runtimes, skill backups and delivery data under `~/.local/share/tandem-relay` separately. Removing skills alone leaves the local queue and client histories intact.

# Existing conversations and automatic delivery

**Tandem Relay 0.5.0 · macOS · verified 28 December 2026**

Use a pair to connect one local Codex conversation and one local Claude Code conversation in the same working folder. A saved endpoint resumes its original ID for a restricted text turn. An open endpoint receives a fixed notification in interactive mode or a bounded text request in [automatic desktop mode](automatic.md). Pairing authorizes background work on those two conversations until you unpair them.

## Choose the right route

| Situation | Route |
| --- | --- |
| Both local desktop conversations should receive and acknowledge text without running relay commands | [Prepare and pair with `--automatic`](automatic.md). |
| Both conversations are closed | Pair the two saved IDs. Send from the terminal. Both conversations wake automatically and retain the exchange. |
| You are asking from a running conversation and want the answer there | Pair the exact IDs. Use `send --return-here` from the sending chat. The answer comes back through its current tool call. The other endpoint must have a working route. |
| Codex desktop has the local thread open | Use `--codex-desktop` with the default local daemon running. [Desktop setup](desktop.md) |
| An open Codex CLI owns the thread | Pair with `--codex-socket default` if its owning App Server is the local daemon. Otherwise supply the exact absolute path to the owning private Unix socket. |
| Claude Code is already open in a terminal or the local Desktop Code tab | Pair with `--watch-claude`, then invoke `/tandem-relay` in that session once and finish the turn. The watcher renews while idle and rearms after subsequent turns. |
| You only want a new consultation | Use the separate temporary [fresh-session launcher](supervised.md). |

For interactive Codex desktop, the local daemon queues a fixed notice for the desktop client to collect. The daemon never resumes a second copy. Close the conversation before choosing saved mode. A PID, terminal title or remembered thread name alone cannot establish ownership. Use a trusted personal OS account, a local filesystem and conversations you have permission to connect.

## Set up an existing pair

In an operator terminal, change to the **same canonical project root** used by both conversations. Use Node 24 and the installed launcher. No approval or permission setting is changed by these commands.

```sh
TANDEM="$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js"
node "$TANDEM" doctor
node "$TANDEM" conversations
node "$TANDEM" pairs
```

The local inventory omits prompts and summaries. It can include unrelated IDs from the same folder. Confirm both complete UUIDs with the conversation owners. Substitute the full values for the variables below. Use one pairing form.

```sh
# Closed, saved conversations
node "$TANDEM" pair --codex "$CODEX_ID" --claude "$CLAUDE_ID"

# Automatic delivery after /tandem-relay prepare in Claude Code
node "$TANDEM" pair --automatic --codex "$CODEX_ID" --claude "$CLAUDE_ID"

# Interactive desktop pairing with command approvals
node "$TANDEM" pair --codex "$CODEX_ID" --claude "$CLAUDE_ID" --codex-desktop --watch-claude

# Open Codex CLI owned by the default daemon and a Claude watcher
node "$TANDEM" pair --codex "$CODEX_ID" --claude "$CLAUDE_ID" \
  --codex-socket default --watch-claude
```

For `--automatic`, prepare Claude before pairing and follow the [automatic setup](automatic.md#pair-once). Other pairings can choose the Codex and Claude routes independently. For `--watch-claude`, open the Claude session before pairing and then run `/tandem-relay Arm the inbox for this paired conversation and finish this turn.` Check `pairs` for a moving `watch_until` value in epoch milliseconds. This is a renewable two-minute lease, refreshed every 30 seconds. A new Stop replaces the prior lease. The old hook cannot reclaim a newer registration. A child session cannot wake the parent.

The hook belongs to the skill. A stopped client, cleared session, stale lease or long machine sleep can interrupt it. Load the skill again if a new turn does not restore the watch. During the gap the job stays in `watching` until a watch starts or the delivery expires. Host limits and normal approval prompts still apply. See [desktop checks and recovery](desktop.md).

Pairing returns a pair UUID. Save it as `PAIR`. Each conversation can belong to only one enabled pair. To switch a route, stop work, unpair and enrol again. Never select a conversation by title alone.

## Send in the background

```sh
node "$TANDEM" send --pair "$PAIR" --to claude <<'QUESTION'
What is a safe way to make a retry idempotent?
QUESTION
```

The command returns a job UUID and retry key. The detached worker uses just that job UUID. The terminal can close. Keep the Mac awake, signed in and connected. Use the returned id as `JOB`.

```sh
node "$TANDEM" receipt --id "$JOB" --wait
node "$TANDEM" send --pair "$PAIR" --to codex <<'QUESTION'
What should an idempotency test assert?
QUESTION
```

The target selects the recipient, and the other conversation receives the answer. A normal pair finishes when the answer is acknowledged. A successful `--return-here` command reports `return_route: caller` and leaves the separate seen flag false. Neither mode verifies the factual accuracy of a reply. Questions and replies are plain UTF-8, up to 8192 bytes each. Never include passwords, credentials or private data from other work.

In interactive mode the fixed cue does not carry question text. The [skill](../skills/tandem-relay/SKILL.md) calls `receive --host codex` or `receive --host claude`, answers a question using `answer --host HOST --id JOB` with stdin, and acknowledges a reply using `ack --host HOST --id JOB`. These commands check the enrolled host, exact session and working folder. A reply can never trigger a third delivery.

## Inspect and stop

| State | Meaning and action |
| --- | --- |
| `queued` | Stored. The worker may be waiting out a cooldown. After an interrupted start, `recover --id JOB` can reclaim only an unreserved leg. |
| `running` | The worker reserved one delivery. Wait for the receipt. |
| `watching` | The enrolled Claude hook must pick up the next delivery. Check whether the lease is renewing with `pairs`. |
| `notified` or `read` | The cue was offered or its message was fetched. A reply or acknowledgment is still required. |
| `done` | The operator can read `untrusted_answer` in the receipt while the body is retained. |
| `uncertain` | A submitted or reserved operation may have happened. Check both histories before considering a new request. Relay will not replay it. |
| `cancelled` or `expired` | No further delivery is scheduled for this job. A submitted client action may have finished. |

```sh
node "$TANDEM" cancel --id "$JOB"
node "$TANDEM" unpair --pair "$PAIR"
```

Cancel applies to unfinished work. Unpair disables both routes and fences pending work. It cannot retract a turn already accepted by a provider. Use the original `--key` only for the exact same question, destination and return mode. A changed payload conflicts.

## Storage and safeguards

- The [SQLite spool](../src/existing/queue.ts) is private to the OS user under `~/.local/share/tandem-relay/delivery/`. Messages are plaintext. Active deliveries expire after 15 minutes. Opening the queue clears bodies after a day and removes jobs and attempt records after 30 days. Vendor histories follow separate retention rules.
- A pair allows one active exchange. Each leg gets one durable reservation before submission. The budget is one wake per target per minute, five per target per hour and ten per folder per hour. A direct reply to a waiting caller needs no second wake. A crash after reservation never triggers a second attempt automatically.
- Each send launches a bounded background process. There is no login job or continuous remote service. A shutdown, permission prompt, profile change, competing writer, archived conversation, lost socket, disconnected watcher or changed checkout can interrupt delivery.
- Codex checks the selected ChatGPT workspace, source, working folder and root, and uses a constrained text turn. Its saved thread API lacks the fresh mode's isolated-tool guarantee. The adapter disables configured integrations, rejects unexpected actions and restores server-reported settings after success. A failed turn can leave stricter settings. Review the client before resuming normal development.
- Claude Code uses a restricted, tool-free saved turn with a fresh process whose PID and ID must match its own inventory. Open watches use the live session and skill permissions. A local profile check cannot prove the historical owner of every saved transcript. Pair only trusted IDs. Processes with control of the same OS account are inside this trust boundary.

## Verification

The [0.5.0 automatic desktop test](automatic.md#what-passed) confirmed both delivery directions, receipts, duplicate suppression and automatic rearming without approval clicks. The following tests cover the earlier routes.

The [0.4.0 saved-session rerun](evidence/existing-live-0.4.txt) passed both ways, including history recall, acknowledgments and duplicate suppression. An [earlier run](evidence/existing-live-initial-0.4.txt) stopped on a split Claude response. The parser now requires both provider IDs to match the fully attributed first block before accepting a continuation with missing input IDs. The final result must still identify the original request and match the assembled text.

The [desktop run](desktop.md#what-passed) used the actual apps and installed skill commands. The [open CLI run](evidence/open-soak-0.4.json) waited 245 seconds after a single manual arm, completed both exchanges and observed two automatic rearms. Its [event log](evidence/open-soak-0.4.txt) shows both reads, replies and acknowledgments. [Skill discovery](evidence/skills-0.4.json) also passed on both clients with isolated profiles.

### Earlier 0.3.0 results

| Signed-in test | Observed result |
| --- | --- |
| [Saved conversations](evidence/existing-live-0.3.txt) | Each client stored a different public test code, closed, and recalled it in a later turn. Each also answered a fresh challenge and acknowledged the other client's answer. Resubmitting the same key returned the same job. |
| [Sender exits](evidence/detached-0.3.json) | The command exited while queued. A later process found the correct arithmetic answer, acknowledgment and completed job. |
| [Open Codex](evidence/open-codex-0.3.json) | One fixed queue cue caused a second model turn in the same loaded root. Both responses were checked in history. |
| [Open Claude Code](evidence/open-claude-0.3.json) | One initial prompt, one idle transition, one matching Stop hook and an automatic second turn. |
| [Both clients open](evidence/open-pair-0.3.txt) | The same two open sessions exchanged challenges, answers and acknowledgments in both directions. The test armed the Claude hook for each direction. Both the [first run](evidence/open-pair-0.3.json) and the [final rerun](evidence/open-pair-final-0.3.json) passed. |
| [Skill loading](evidence/skills-0.3.json) | Both installed client binaries expanded their respective skill files in isolated profiles. A loopback test also checked the Claude hook and automatic turn. |

The 0.3.0 tests above used dedicated conversations, real signed-in model turns and synthetic data. The open-pair harness exposed three restricted test functions through Codex dynamic tools and a Claude MCP server. They call the same delivery operations as the installed skill commands. A normal interactive session uses the skill and its usual shell permissions. No user project chat was selected. Test histories may remain visible. All test pairs were unpaired.

An early saved-session attempt stopped when the Claude process registered before it was idle. The worker now waits briefly for the exact process to settle and refuses other owners and permission waits. An early Codex cue caused a second turn but failed the test's exact history check. The revised controlled prompt and per-turn checks subsequently passed. See the separate 0.4.0 evidence for the local desktop clients.

To reproduce, run `npm run check` and `npm run test:skills` offline. The following commands consume both providers' usage and create test conversations.

```sh
npm run test:existing
npm run test:open -- --soak
```

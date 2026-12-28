# Fresh sessions · 0.2.0 verification record

> This historical report covers the temporary-pair mode. For the current 0.5.0 release, see [existing conversations and automatic delivery](existing.md). The examples below refer to the previous installation.

**28 December 2026 · macOS arm64 · Codex 0.180.0 · Claude Code 2.1.358**

The signed-in clients exchanged questions and answers in both directions. The supported live unit is a fresh pair of CLI sessions working in an empty, temporary folder. A skill invoked in an existing chat can launch that pair and report the answer. It cannot attach to a named chat or forward its history.

## What passed

| Check | Observed result | Evidence |
| --- | --- | --- |
| Codex → Claude Code → Codex | 6 sender calls and 5 recipient calls. The code matched, the original was accepted and completed, and the linked answer was read and marked seen. | [Two-way live log](evidence/live-0.2.txt) |
| Claude Code → Codex → Claude Code | 6 sender calls and 5 recipient calls. A different code matched. Both stored records passed the same checks. | [Two-way live log](evidence/live-0.2.txt) |
| Ordinary question to Claude Code | The installed launcher ran outside the source tree. Claude explained why retrying with a stored idempotency key can prevent a duplicate charge. | [Answer and receipt](evidence/ask-claude.json) |
| Multiline question to Codex | Asked for 29 plus 13 and specified a short sentence. Codex returned “The sum is 42.” | [Answer and receipt](evidence/ask-codex.json) |
| Sign-in and isolation | Both sign-ins available, one isolated Codex root opened, zero model turns in the diagnostic. | [Startup report](evidence/doctor.json) |
| Skill discovery | Both real CLIs listed the skill and expanded its full instructions using temporary profiles and a loopback model. The personal files matched the source. A separate Codex user-profile listing found one enabled entry. | [Discovery results](evidence/skills.json) and [test procedure](../scripts/verify-skills.mjs) |
| Local simulation | Four clients, two directions, four identity mismatches and eight decoy reads rejected. Two messages survived restart. No pending mail remained after acknowledgment. | [Offline demo](evidence/demo-0.2.txt) |
| Regression suite | 134 implementation tests and 48 reference tests passed. Formatting and strict TypeScript also passed. | [Mac run](evidence/mac-check-0.2.txt) |

The live exchanges use a ChatGPT sign-in and a first-party Claude sign-in. They consume provider usage. The question and answer examples above contain only synthetic test data. The log omits credentials, native account and session identifiers, paths, and challenge text.

### An interrupted run

An earlier reverse-direction question stopped after storage with a Codex identity error, before a verified recipient read. The error was too broad to establish the exact cause. The controller now checks for a resolved workspace before starting a thread, pins it, and reports separate account, thread, turn and call errors. A [regression test](../tests/managed-codex.test.ts) covers delayed routing and a login change during startup. Both live challenges and a new reverse-direction question subsequently passed. A later failure must still stop the exchange. Never assume an interrupted question was undelivered.

## Run a check

After [installation](../README.md#install-from-source), run these from any folder.

```sh
TANDEM="$HOME/.local/share/tandem-relay/0.2.0/dist/src/tandem.js"
node "$TANDEM" doctor
node "$TANDEM" demo
```

The first command reads sign-in status and starts an empty Codex root. The second uses simulated clients. Neither asks a model for an answer. Run the next commands only when both accounts may be used. Each question is a new exchange.

```sh
node "$TANDEM" verify
node "$TANDEM" verify --to claude
node "$TANDEM" ask --to codex <<'QUESTION'
What is the sum of 29 and 13?
Please include the number in one short sentence.
QUESTION
```

Use a quoted delimiter absent from the question. The launcher accepts plain UTF-8 on standard input, trims the message and rejects empty text, excessive input, control characters and common credential patterns. Keep sensitive material out even if it passes the filters. The body limit is 8192 UTF-8 bytes. Keep questions short so that the sender can reproduce them exactly. A changed question is rejected before storage.

Successful commands emit JSON on stdout. Live progress and a redacted failure code go to stderr. The sender verifies the original status and reads the linked answer. The controller also checks the broker's two sent records. A verified receipt establishes delivery and acknowledgment. A technically wrong answer can still have a valid receipt.

## How the live path works

1. The [launcher](../src/tandem.ts) starts a [private controller](../src/managed/exchange.ts). Its temporary directory contains an empty working folder, an isolated SQLite store and two authenticated local sockets for the client adapters. A dedicated broker process owns the database. The controller ignores persistent relay state.
2. [Codex](../src/managed/codex.ts) runs a fresh ephemeral App Server thread with isolated dynamic tools and no execution environment. The controller matches tool announcements to calls by thread, turn, call, tool and arguments. It rechecks the signed-in account, loaded root and active state before and after the operation. Valid calls pass through the official MCP client and a dedicated stdio server.
3. [Claude Code](../src/managed/claude.ts) runs restricted with a fresh session ID, a single temporary MCP configuration, no general-purpose tools and session persistence off. The [gate](../src/managed/gate.ts) matches the assistant tool announcement, PreToolUse hook and MCP metadata. It checks the root process, working folder, session, source, tool name, arguments and use ID. Each grant is single-use and expires after 15 seconds. The controller compares sign-in state before and after each call.
4. The controller enrols the two verified roots in the empty working folder. It declares initial presence. Each later model operation needs its own broker permit. The [receipt validator](../src/managed/receipt.ts) limits each direction to one question, one linked reply and the expected reads and decisions. It does not authorise a second destination or offline fallback.
5. A live challenge gives a random code only to the sender. The recipient's starting prompt has no code. The required answer contains the code from the fetched message. An ordinary question follows the same flow with a free-text reply. The broker and both clients shut down on normal completion or handled failure. The temporary directory is removed.

The private sockets assume a trusted local OS user. An unrestricted process running as that user could access temporary files. Hard termination or power loss may leave private state. Local cleanup cannot delete provider-side records. The 45-second lease and per-turn limits can interrupt a slow exchange. No command automatically retries a customer question.

## Installation, recovery and removal

The [installer](../scripts/install-skills.mjs) stages a locked production dependency install with lifecycle scripts disabled. It verifies the runtime inventory and both skill copies. Run `npm run skills:install` again to verify an unchanged installation. The three destinations are dedicated to this release.

| Destination | Purpose |
| --- | --- |
| `~/.agents/skills/tandem-relay/` | Codex instructions and display metadata |
| `~/.claude/skills/tandem-relay/` | Claude Code instructions |
| `~/.local/share/tandem-relay/0.2.0/` | Versioned runtime, migrations, dependency inventory and offline demo |

If a destination differs, preserve and inspect the changed copy before moving it aside. To remove this release, finish active exchanges and move just these three directories outside the skill search paths. No global settings, MCP configuration, login items or vendor permission files require restoration. The earlier broker's `RELAY_HOME`, default storage names, IPC protocol identifiers and `relay_*` tool names remain compatible.

| Symptom | What to check |
| --- | --- |
| Missing skill | Start a fresh local client session. Check the personal path and local skill policy. Restricted subprocesses intentionally receive explicit instructions. |
| `HOST_MISSING` or `UNTESTED_CLIENT_VERSION` | Inspect the installed client versions and [recognised locations](../src/managed/hosts.ts). Review the new client before changing a pin. |
| `CLAUDE_LOGIN_REQUIRED`, `CODEX_LOGIN_UNVERIFIED` or `CODEX_WORKSPACE_UNVERIFIED` | Verify the selected first-party login and workspace in the corresponding client. Run `doctor` before sending. |
| Call denied, timeout or incomplete result | Check the last verified step. If the original was already stored, delivery may have occurred. Start another exchange only after deciding a new request is appropriate. |
| Cleanup error | Inspect private temporary state locally after the child processes stop. Keep messages and account data out of shared logs. |

## Limits

The skill expansion checks use an offline provider. The signed-in live checks use the launcher directly. Existing GUI chat caches, desktop approval flows, multi-session live decoys, Linux and hosted CI remain unverified. Automatic wake-ups, project attachment and resumed chats are disabled. See the [compatibility report](compatibility.md) for the separate acceptance work those surfaces require, and the [documentation review](sources-2026.md#skills-and-signed-in-sessions-in-020) for the upstream references.

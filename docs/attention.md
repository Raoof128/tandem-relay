# Reminders, dispatch and recovery

Reviewed on 28 December 2026. The broker records local reminder state. Release 0.4.0 implements a separate [existing-session delivery queue](existing.md) with Codex App Server and Claude Stop wakes. The original broker reminder model, Events and Monitor remain separate. The reminder subsystem has no dispatch loop, event advertisement or model launcher. The [fresh-session mode](supervised.md) remains available. Tests supply mock evidence, a fake sink and a clock. A successful mock submission proves only that the intended packet reached the mock.

## What the broker stores

A message and its eligible reminder commit in the same SQLite transaction. A deliberate offline deposit skips the reminder until a verified rebind. Each mailbox retains one high-water mark, a stable event ID for the current burst, the current generation and the last covered sequence. Hints contain no peer text. Expiry, consent, scope and identity checks belong to the broker. A hook needs an independently authenticated owner and a fresh count of eligible pending mail before using `checkpoint`. The helper returns a fixed sentence at most once per new sequence, with a one-minute cooldown.

A complete pending scan covers its starting snapshot only. The broker verifies the reader and cursor. An incomplete scan, another folder, an operator view, a retired generation or a disconnected principal cannot clear the hint. The reminder and explicit fetch, decision and outcome remain independent. Pending mail can still be checked manually if a reminder or the last page is lost.

## What the mock dispatcher tests

1. Wait 250 ms from the first arrival. Further arrivals join the burst. A simulated controller proves the exact owner, pending sequence, route, grant, permission state and opt-in. A blocked or unknown state prevents submission.
2. Reserve one attempt and debit its budget in a write transaction. Commit before calling the mock. Recheck authority, the pending snapshot and any intervening scan. Send only a fixed cue or a pending flag. The mock gets an opaque event ID and a cancellation signal.
3. A positive submission is recorded as `sent`. Timeout, exception, lost confirmation and interrupted dispatch become `uncertain`. A replacement generation ignores the old callback. Scans that raced the attempt reconcile on completion. A verified covering scan or an explicit resolution of the matching attempt can retire uncertainty. No second route runs.
4. Recover the store before accepting new bindings. A child-process fixture exits after mock submission, before confirmation is recorded. Its parent reopens the WAL database, verifies integrity and checks the uncertainty barrier. This models process death only.

The simulation limits each mailbox to one attempt per minute, five per hour and two per conversation. A project has a manual pause and a conservative ceiling of ten attempts per hour across mailboxes. Even a withheld reservation consumes budget. There is no automatic human-reset inference. The simulation keeps the attempt ledger for the life of the fixture. A real deployment still needs verified operator controls, configurable lower limits, an evidence-retention policy, battery and sleep testing, and a review of each transport.

## Earlier offline route designs and remaining checks

The 0.4.0 worker uses the authenticated App Server protocol directly and a Claude skill Stop hook. The following sketches describe alternative transports.

| Route | Implemented offline | Required before use |
| --- | --- | --- |
| Existing Codex CLI | A pure argv preview requires an absolute binary, an explicit Unix socket, an exact UUID and matching trusted observations. Warnings and ambiguous exits produce uncertainty. | Independently identify the owning endpoint, account, workspace and loaded root. Test file and socket replacement and prove there is no daemon fallback on the exact build. The [CLI reference](https://learn.chatgpt.com/docs/cli/reference) documents queue addressing and a success exit with a resume warning. Relay never requests resume. |
| Existing Claude Code | A push-only stream model accepts an empty subscription argument object and emits `pending: true` only. It checks a dedicated owner lookup, sends active first, echoes the request ID, tracks quiet intervals and terminates on lost authority. Cancellation is scoped to one stream. | Verify the [Claude Code eligibility requirements](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server) and a separate subscription grant in a disposable terminal. Prove the stream belongs to the exact root across clear, resume and reconnect. Test SDK backpressure and delayed cancellation before advertising Events. |
| Managed Codex | An owned thread receives a preview of `turn/start` with empty input and fixed tool output. | Recheck the exact [App Server schema](https://learn.chatgpt.com/docs/app-server) and thread owner. Confirm whether the cue entered an existing turn or started a new one. |
| Managed Claude | An owned stream gets a synthetic verbatim message preview with next priority and no human origin. | Verify support against the [TypeScript Agent SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage), including SDK 0.3.280 and Claude Code 2.1.248 minimums for verbatim input. Test real stream cancellation and accounting separately. |

Both managed previews require idle consent even when the last observation showed an active turn. A transition to idle can occur after the check.

### Claude Events and Monitor

The [Events extension](https://modelcontextprotocol.io/extensions/events/overview) is in beta. The [push protocol](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) and [SDK guidance](https://ts.sdk.modelcontextprotocol.io/v2/servers/events.html) specify subscription correlation, lifecycle and optional replay. The model uses the 2026-07-28 protocol, disabled replay, a null cursor and a false truncation flag. It ignores saved cursors and never emits historical mail. A test clock drives heartbeats, with a 30-second default. Reconcile from the inbox after any gap. The model permits one principal per connection and conservatively ends a stream after 20 emitted cues or when the host reports 20 unattended responses. The two counters measure different events.

Claude's public beta requires version 2.1.345 or later, an eligible claude.ai plan, a compatible model, a local interactive terminal, Code Mode off, feature flag access, no LLM gateway, a supported permission mode, an enabled beta and explicit subscription approval. The model receives the outcome of these host checks as simulated evidence. Never change permissions to obtain eligibility.

[Monitor](https://code.claude.com/docs/en/tools-reference#monitor-tool) follows Bash permission rules. Its default deadline is five minutes, with a 30-minute ceiling and a ten-minute ceiling for single-prompt noninteractive runs. A folder alone cannot authenticate a shell. No watch command is installed or automatically rearmed.

## Reproduce locally

Run from the project root after installing the locked dependencies.

```sh
npm test -- attention codex-queue claude-events managed
```

The fixtures never send a vendor message, change a profile or require an account. Live acceptance must record the submission, authenticated fetch, explicit decision and reply separately in each direction.

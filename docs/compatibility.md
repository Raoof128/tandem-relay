# Host compatibility and evidence

**28 December 2026 · macOS 27.3.1 arm64**

See [automatic desktop delivery](automatic.md) for 0.5.0.

The [signed-in two-way run](supervised.md) proved delivery for fresh supervised CLI pairs. The [0.4.0 end-to-end report](existing.md#verification) also covers saved conversations, open CLI conversations and both [local desktop clients](desktop.md).

The earlier direct Codex controller passed the concurrent routing check. A single stdio server process saw the correct thread ID for each of two blank conversations with identical tool arguments. Both the SDK instrument and Relay’s compiled handler passed. That controller can invoke tools itself. This result does **not** authenticate a model, the owner of a signed-in account or a caller in an existing chat.

## What works on each surface

| Source → destination | Evidence on this Mac | Access decision |
| --- | --- | --- |
| Isolated Codex App Server → SDK instrument | Two concurrent controller calls, distinct roots, one shared process, both IDs matched. The requests carried MCP 2026-07-28. | Metadata check only |
| Isolated Codex App Server → Relay stdio | Same pair of roots and identical presence arguments went through the compiled decoder, SDK and Relay schema. Both IDs matched on one shared process. | Test backend only. No broker enrolment |
| Isolated Codex App Server → `stdio --host codex` | Both roots called `relay_inbox` through the actual CLI. Both received `IDENTITY_UNVERIFIED`. | Access denied as intended |
| Fresh Codex CLI → Claude Code CLI | Sender found exactly one peer. Claude fetched, accepted, replied and completed. Codex fetched the linked answer and marked it seen. | Supervised launcher |
| Fresh Claude Code CLI → Codex CLI | Per-call Claude hook and stream evidence matched the MCP requests. Codex read, accepted and answered. Claude read the reply and checked the outcome. | Supervised launcher |
| Existing closed CLI conversations | Both signed-in clients recalled their own earlier test code, answered and acknowledged in both directions. | Explicit pair, detached worker |
| Open Codex and Claude Code | A fixed queue cue and Claude Stop hook woke both clients. The integrated two-way test used three restricted test tools. | Exact socket and scoped watcher |
| Codex desktop ↔ Claude Desktop, automatic | [Both directions passed](evidence/automatic-0.5.json) with exact replies, receipts and rearming. No approvals were clicked. | Explicit automatic pair, local Code tab, native queue and scoped hooks |
| Codex desktop ↔ Claude Desktop, legacy interactive | [Both directions passed](evidence/desktop-0.4.json) on the same existing pair. Claude’s Manual mode requested one-time approvals. | Default local daemon, scoped Claude hook and exact saved IDs |
| Regular Claude Chat, Cowork, hosted sessions and IDE-only endpoints | Outside the tested desktop interfaces | Unsupported |
| Checkpoint hooks, native idle cues, Monitor, Events and SDK inputs | No authorised end-to-end run | Disabled |

The offline demos use separate simulated principals. They cannot turn a disabled row into a host pass. The following baseline probes deliberately excluded user profiles and model turns. The live tests have separate logs and use real sign-ins.

## Reproduce the baseline

The table below records the macOS client baseline. The [CI workflow](https://github.com/Raoof128/tandem-relay/actions/workflows/check.yml) exercises the isolated implementation on macOS and Linux without provider accounts. Linux desktop delivery remains untested.

| Isolated command | Local result |
| --- | --- |
| `node --version` · `node -p "process.versions.sqlite"` | v24.21.0 · 3.53.4 |
| `codex --version` | codex-cli 0.180.0. Used the Homebrew executable directly, avoiding the optional HUD wrapper. [Release](https://github.com/openai/codex/releases/tag/rust-v0.180.0) · [23 December changelog](https://learn.chatgpt.com/docs/changelog) |
| `claude --version` | 2.1.358 (Claude Code). [24 December changelog](https://code.claude.com/docs/en/changelog) |
| `codex queue --help` | Shows `--thread`, `--message`, optional `--resume` and explicit `--remote unix://PATH`. A failed optional resume can still exit successfully. No queue command sent. |
| `codex app-server --help` | Supports `--stdio`, `--listen`, `generate-ts` and `generate-json-schema`. |
| `claude agents --help` | Advertises `--json` and `--cwd`. No session list from a user profile was requested. |
| `claude mcp --help` | Shows configuration, diagnostic and server commands. No direct tool-call command appeared. A server health check cannot prove caller identity. |

Run the following after dependency installation. The first test runs only fakes. The next command runs version and help checks in fresh directories. The last command runs the opt-in test with a **trusted absolute Codex executable**. Substitute the actual executable on other installations.

```sh
npm test -- probe
node --input-type=module -e "import {probe} from './dist/src/probe.js'; console.log(probe())"
node scripts/probe-codex.mjs /opt/homebrew/bin/codex
```

[Version probe](../src/probe.ts) checks conventional installation paths with no checkout PATH lookup. Unsupported wrappers or other locations can report unavailable. Its child environment omits inherited credentials. Reports contain allowlisted versions and booleans. A version match never enables routing.

The operator can run `node dist/src/cli.js doctor` for these diagnostics with local broker status. `node dist/src/cli.js live-check` keeps the legacy stock-client diagnostic and exits 2. **`npm run test:live` now starts fresh signed-in model turns** through the supervised launcher.

[Direct probe](../scripts/probe-codex.mjs) starts a disposable, read-only, local-provider fixture over stdio. It first checks that filtered and loaded thread lists are empty. It creates two ephemeral roots, verifies both are loaded by this controller, then sends paired `mcpServer/tool/call` requests. One pair targets an SDK 2.6.0 instrument and the second targets [Relay’s actual stdio transport](../src/mcp.ts) with a test-only presence callback. A third pair verifies denial by the [compiled CLI](../src/cli.ts) when these threads attempt to check an inbox without a verified binding.

The script compares transient tags in memory, emits a summary and cleans its temporary home. It never invokes `turn/start`, resumes a chat or answers an approval. It does not load account credentials or send project data. Only run reviewed code with a trusted executable and installation. Local system policy still applies.

### Direct probe output on this Mac

```json
{
  "step": "complete",
  "identityVerified": false,
  "wakeEnabled": false,
  "empty": true,
  "twoLoadedRoots": true,
  "threadIdMatched": true,
  "sharedInstance": true,
  "modernEnvelope": true,
  "relayThreadIdMatched": true,
  "relaySharedInstance": true,
  "unenrolledDenied": true
}
```

A relative executable argument and an executable exiting unsuccessfully both produced nonzero status without raw subprocess output. A failed check establishes no host capability. The protocol observed above applies to the SDK instrument. Relay’s compiled callback independently verified the per-call field.

## Generated schema checks

Both generators succeeded against 0.180.0. Recreate the output in a fresh directory outside any checkout. The commands leave the generated types under the printed directory for inspection.

```sh
(
  set -eu
  umask 077
  binary=/opt/homebrew/bin/codex
  home="$(mktemp -d)"
  cd "$home"
  mkdir .codex
  for kind in generate-ts generate-json-schema; do
    env -i PATH=/usr/bin:/bin HOME="$home" TMPDIR="$home" CODEX_HOME="$home/.codex" \
      "$binary" app-server "$kind" --out "$home/$kind"
  done
  printf '%s\n' "$home"
)
```

| Local v2 type or schema | Observation | Implication |
| --- | --- | --- |
| `Thread` | Separate `id`, `sessionId`, `parentThreadId`, `forkedFromId`, `cwd`, `preview`, `turns` | Bind one root ID only. The session tree can share a session ID. Discard previews and history. |
| `ThreadListParams` | Supports `currentAccountOnly`, `useStateDbOnly`, `sourceKinds`, exact `cwd` array, `archived`, `cursor`, `limit`, included/excluded IDs | Pin all filters on each page. Account filtering defaults off. Include only approved nested paths. |
| `ThreadReadParams` | `threadId`, optional `includeTurns` | Request metadata only, with `includeTurns:false`. |
| `McpServerToolCallParams` | Requires `threadId`, `server`, `tool`. Optional `arguments`, `environmentId`, `_meta` | A controller can generate a tool call. A valid thread ID is only one input to authentication. |
| `TurnStartParams` | Requires `input` and `threadId`. Optional `toolOutput` | A possible managed input surface. The probe never used it. |

## 2026 evidence and decisions

### Codex

The [App Server guide](https://learn.chatgpt.com/docs/app-server) distinguishes local loaded threads from stored listings and describes starting turns with tool output. A newly launched App Server can establish only its own loaded set. The [tagged thread type](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/schema/typescript/v2/Thread.ts) and [list parameters](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/schema/typescript/v2/ThreadListParams.ts) agree with the local schema. A lookup must reject ambiguous, incomplete or unowned records.

The 0.180.0 source has separate paths for [controller calls](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/mcp_processor.rs) and [agent tool calls](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/mcp_tool_call.rs). Both describe thread metadata. The probe exercised only the former. [Feature defaults](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/features/src/lib.rs) allow shared MCP connections and lazy launch. A cached tool catalog can defer starting the server, and child [hooks](https://learn.chatgpt.com/docs/hooks) can use their parent’s session ID. Neither process startup nor a hook session ID establishes a root caller. See [MCP configuration and startup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

For a future queue test, [CLI endpoint selection](https://learn.chatgpt.com/docs/cli/reference) must resolve to the already verified private owner endpoint. Require a fresh matching profile, checkout, loaded root, idle consent and clear approval state. A fixed hint could cost usage. A queue response cannot prove fetch, decision or task completion. [ChatGPT webhook subscriptions](https://developers.openai.com/plugins/build/mcp-events) use another delivery model and cannot prove a local CLI route.

### Claude Code

The [agent view](https://code.claude.com/docs/en/agent-view#list-sessions-as-json) can list background work with no running process, and a full ID or title can be absent. Revalidate each cwd and profile before disclosing any record. The [environment variable reference](https://code.claude.com/docs/en/env-vars) explains why a stdio server can keep an obsolete session ID across `/clear`. A fresh hook session and a validated per-call correlation are both needed. [PreToolUse](https://code.claude.com/docs/en/hooks) supplies tool provenance and `tool_use_id`. Permission prompts lack that same correlation field. Check approved MCP source in addition to name.

The [reported tool-use metadata](https://github.com/anthropics/claude-code/issues/41836) and [ID-less resume mismatch](https://github.com/anthropics/claude-code/issues/115927) are community observations. Neither establishes a contractual MCP session identifier. Test correlation separately for [legacy and modern MCP negotiations](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning). Missing, stale, replayed, cancelled or child permits must fail even if a connection survives.

[Events entered public beta on 15 December](https://claude.com/changelog/mcp-event-subscriptions-in-claude-code). The installed version clears the 2.1.345 minimum. [Eligibility](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server) also depends on plan, local interactive terminal, model, flags, permission mode, gateway, Code Mode and a 2026-07-28 connection. Exiting or clearing ends a subscription. No account or subscription checks were attempted. [Channels](https://code.claude.com/docs/en/channels) can fail on that revision. Do not change protocol or permissions as a fallback. [Monitor](https://code.claude.com/docs/en/tools-reference#monitor-tool) is time-limited and subject to Bash permissions. The [native inbox](https://code.claude.com/docs/en/cross-session-messaging) has its own controls. No private socket or host token belongs in this bridge.

For a separately authorised [managed stream](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode), the [TypeScript Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage) describes `isSynthetic`, `client_composed` and `priority`. Omit human origin. The documented `client_composed` floor is Agent SDK 0.3.280 plus Claude Code 2.1.248. A new managed session does not establish control over an existing terminal.

## Remaining acceptance for additional shared projects and wake features

1. Use a disposable checkout, two same-title roots per vendor, a decoy checkout and explicitly approved profiles. Record build and account category without raw IDs, account values, prompts or paths.
2. Prove root identity per call, including simultaneous identical calls, shared connections, child exclusion, cancelled approvals, stale permits, clear, fork, explicit and implicit resume, profile change, sleep and broker restart. Verify access after an awaited operation as well as at entry.
3. With every wake off, test each direction independently. Check the decoys for both metadata and body access. Record stored, fetched, explicit decision, linked reply and reported outcome separately. Repeat after changing each task and after a same-task reconnect.
4. Only after both endpoints pass, test one explicitly approved cue path at a time. Check waiting-on-human and revoked cases, exclusive subscription ownership, cancellation, no replay, lost confirmation and the absence of any fallback send. Record the last observed state even if delivery stops early.
5. Repeat on each intended desktop, IDE or managed client. A CLI result applies only to its tested version, account category, endpoint and direction.

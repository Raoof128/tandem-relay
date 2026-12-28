# Tandem Relay · implementation guide v3

**28 December 2026 · original broker architecture**

See the [0.5.0 existing-session guide](existing.md) for current access, delivery and wake behaviour. This document records the 0.2.0 broker and temporary pair.

This historical guide describes the first broker implementation. For current pairing and delivery, see the [existing-session guide](existing.md).

## 1. What the user sees

Use [the supervised launcher](supervised.md) for a live question. To learn the mailbox operations offline, start with `npm run playground`. A sender sees matching peers, a storage receipt and separate decisions. A recipient sees metadata until an explicit read. A decoy who guesses a message number gets no content or confirmation. The sandbox controller resolves letters to exact enrolled identities and local message numbers to opaque IDs. Those shortcuts never reach the public tool schema.

The demo supports manual inbox checks, explicit offline deposits, same-task reconnects and status after restart. The playground accepts custom text and has a help command. Restart kills only the disposable broker. The operator CLI has independent read-only views. Neither a preview nor an inbox scan counts as agent retrieval.

## 2. Installed clients and 2026 evidence

| Surface | What was established | Access |
| --- | --- | --- |
| Codex CLI 0.180.0, disposable App Server | Two blank loaded roots, identical concurrent controller calls, distinct per-call thread IDs, one shared MCP process. The real Relay decoder also preserved the IDs and refused unenrolled access. | Routing probe only |
| Codex CLI 0.180.0, signed-in | An isolated, ephemeral App Server root sent and answered questions via dynamic calls tied to its thread and turn. | Supervised pair |
| Claude Code 2.1.358, signed-in | Restricted CLI calls correlated across the assistant stream, PreToolUse hook and MCP connection. Each session ran exactly once. | Supervised pair |
| Official TypeScript SDK 2.6.0 | Modern discovery and legacy initialization, strict arguments, structured results, error redaction and cancellation tested | Fixtures and supervised pairs |
| IDE, desktop, resumed chats, Events, Monitor and idle cues | No approved end-to-end host run | Disabled |

The [compatibility report](compatibility.md) records exact commands, observations and required evidence. A controller can issue a tool call itself. That is why the shared-process result establishes routing only. The separate [signed-in exchange](supervised.md) requires tool calls from each model and two independent stored records.

## 3. Reuse decision

Use the small local broker for this prototype. The [pinned source comparison](adr/001-reuse.md) found that one candidate allows history access across named lanes and the other can treat a shared process as one identity. The build requires exclusive body access, per-call authority, explicit decisions and both task revisions in a reply. No competing package was executed or installed. Reconsider a supported upstream API after it passes the same tests.

## 4. Architecture and authority

```mermaid
flowchart LR
  User[Fixture operator] --> Control[Trusted test controller]
  Control -->|Admin capability| Broker
  Control -->|One call permit via child IPC| Adapter
  Client[Four simulated roots] <-->|MCP stdio| Adapter[SDK server per process]
  Adapter <-->|Role authenticated local socket| Broker[Foreground broker]
  Broker --> SQLite[(Mail, receipts, grants, audit)]
  Broker --> Cue[Fixed local reminder]
```

This diagram covers the offline demo. The [live controller](../src/managed/exchange.ts) replaces the simulated clients and adapters with an isolated App Server, restricted Claude Code process and two private MCP endpoints. Both use the same broker.

The controller in [the demo](../tests/demo.ts) supplies synthetic evidence. The operator channel trusts it. The [fixture adapter](../tests/fixture-adapter.ts) checks each expected thread or tool-use reference and submits a single-use permit. Credentials never appear in tool arguments. A stock installation has no controller issuing these permits. Future integrations need independent corroboration of account, checkout, runtime, root and current call. They must reject a missing reference even on a previously authenticated connection.

| Boundary | Enforced rule |
| --- | --- |
| Checkout | Resolve root, common Git directory and worktree Git directory separately. Compare filesystem identity, approved profile pair and current checkout evidence. A submodule, moved directory or unrelated clone cannot inherit authority. |
| Project | Discovery defaults to one checkout. A wider search needs the exact pair of enrolled trees in the same repository and profile pair. Withdrawal retires its grant ID. A later grant cannot release prior mail. |
| Enrolment | An administrator admits a known root. The comparison code expires in two minutes. An independent random nonce retrieves the pending binding once. Approval places the session in a joining state. A fresh declaration is required before access. |
| Execution | A 45-second lease is renewed by authenticated activity. A permit names the mailbox, generation, task revision and tool, expires in 30 seconds and is consumed once. After a gap the controller must re-enrol. No background heartbeat assumes that a chat is alive. |
| Assignment | Task, area, intended path set and checkout changes fence old work. Returning to an earlier label does not restore its revision. Activity alone preserves the revision. |
| Transport | One local socket, no TCP listener. The adapter and operator have separate keys. Fresh challenges authenticate both endpoints. Requests and replies use distinct session keys. Frames are bounded and timed. State, lock and endpoint checks precede use. |

A shared OS account remains one trust domain. Node's portable socket API here cannot verify the peer UID directly. The implementation checks filesystem ownership, socket identity, role credentials and per-call authority. An agent with unrestricted shell access as the operator can bypass organisational separation. Use separate OS accounts or strict sandboxes for hostile projects.

## 5. Contract and selection

The [closed schemas](../src/contract.ts) define all ten tools. No tool can create a grant, set a sender, run a command or start a model. Tool output is checked in the broker transaction and again before it reaches MCP. Invalid envelopes and unknown tools receive protocol errors. Correctable argument and domain errors carry a safe code and guidance.

| Tool | Meaning |
| --- | --- |
| `relay_presence` | Declare task and area, with optional paths and activity. Confirm a reconnect before reading any mail. |
| `relay_find` | Search enrolled peers by provider, checkout, task tokens, area, branch and exact relative path. Resolve an ambiguous row with its full mailbox ID. |
| `relay_send` | Store a root message using a short-lived target and caller-retained retry key. |
| `relay_inbox` | Page through pending, deferred, accepted or history metadata. Continue with the returned cursor. |
| `relay_read` | Return the recipient's untrusted body and record its first authenticated retrieval. |
| `relay_ack` | Record one decision after retrieval, or a later outcome for accepted work. |
| `relay_reply` | Derive destination and conversation from the fetched parent. Reverse both original identities and revisions. |
| `relay_status` | Return participant-only decision, outcome, timestamps, delivery expiry, abandonment, linked reply IDs and event cursor. |
| `relay_wait` | Wait for mailbox activity or a particular reply or decision, with cancellation and expiry checks. |
| `relay_claim` | Acquire, refresh or release advisory paths atomically. No file is edited. |

The broker counts plausible disconnected matches before hiding rows or paging. It withholds implicit targets on ambiguity. Active claims rank first. A target lasts at most 60 seconds and must still match both executions, both tasks and the applicable grant. A claim-only path must still be held at send time. Metadata previews contain at most two paths. The encrypted 65,536-byte frame leaves 48,900 bytes for JSON. Find pages reserve additional room for cursor and envelope fields.

Discovery completeness refers to the authorised registry. [Native catalogue readers](../src/adapters/catalog.ts) are separate, fixture-tested filters for future verified transports. They return anonymous unavailable rows and never issue targets. This build does not scan private chat history or discover every existing session.

## 6. Durability, expiry and recovery

A single writer runs immediate transactions with foreign keys, WAL and full synchronization. The broker checks the SQLite floor, integrity, foreign keys, application ID, version and schema against a fresh in-memory reference. A missing view, constraint, index or trigger stops opening the store. Existing unrecognised stores are never converted.

1. Consume the current permit, validate the tool input and resolve the stable destination. An unchanged retry uses a digest over the logical request, independent of the physical generation. A stale handle cannot create new work. Keep the original retry key for uncertain outcomes.
2. Commit mail, event positions for both participants, a redacted audit event and any eligible hint together. A failed commit creates no receipt. A deliberate offline deposit requires explicit recipient and sender consent plus a fresh offline-only target. It creates no wake.
3. A scan fixes a high-water sequence and checks eligibility on every page. Only an authenticated, complete pending scan can retire a reminder. Hidden sequences prevent false coverage. Human views and other folders have no such effect.
4. Fetch is repeatable until the deadline. A deferred request can be resolved before expiry. Only accepted work permits a terminal outcome. A reply can still be sent while previously accepted work remains open after delivery expiry. Completion remains a peer report.
5. On restart all active executions, permits, scan cursors and claims are fenced. Pending work becomes available after the same verified task is declared. A fork or replacement task gets no prior authority.

| Limit | Effective policy |
| --- | --- |
| Text | 8,192 UTF-8 bytes per body, 20 paths of up to 512 bytes, 100 characters for a task, 48 for an area |
| Send | 20 new sends per minute per mailbox, 200 pending, deferred and open accepted items per recipient combined, 256 replies per parent |
| Delivery | Default one day, minimum one minute, maximum seven days. Reads enforce expiry even when cleanup is late. |
| Retention | Expired bodies are nulled. The request digest is removed after seven days. The stored key is a hash. Open accepted work is abandoned after 30 days. Complete closed trees can be purged after 30 days. |
| Cursors | Private, generation-, task-, policy- and operation-bound. Five-minute lifetime. A restart requires a new scan or status call. |

A receipt can survive a lost response. External edits cannot be made exactly once by this broker. Check the message ID and current diff before resuming work. Logical redaction cannot erase historical backups, WAL remnants or provider history.

## 7. Active checks and notifications

The verified controller can request a fixed checkpoint cue using a purpose-specific permit. The [hook helper](../src/hooks.ts) suppresses Relay calls, unsupported events, unrecognised text and queries taking over 150 ms. No project hooks are installed. Manual inbox checks remain available in the sandbox.

One wait may be active per mailbox. It defaults to ten seconds and caps at twenty. Register first and reread committed events. An early matching reply returns immediately. Unrelated activity and bare fetches do not satisfy a message-specific wait. Cancellation, timeout, revocation and changes of generation or assignment require revalidation. Avoid a polling loop.

The [notification review](attention.md) distinguishes a local hint from a submitted, uncertain or confirmed cue. Mock transports cover cooldowns, coalescing, endpoint changes, permission waits, subscription cancellation and crash recovery. Neither a worker nor an automated reply loop is connected to a vendor.

## 8. Editing conflicts and data protection

Claims last ten minutes. They use exact checkout-relative paths, filesystem case behaviour and existing symlink parents. A conflict returns `CONFLICT` without partially acquiring the other requested paths. Coordinate before changing a shared file. Claims do not lock an editor or Git.

Treat body, task and path text as untrusted. Credential patterns and control filters reduce accidental disclosure but cannot recognise every secret. A proposal never approves a command. Mail is plaintext within a private local directory. Protect the account, local disk and snapshots. Never place state inside a checkout. Keep test traffic fictional.

## 9. Implementation map

| Original task | Files and observed status |
| --- | --- |
| 0 · baseline | [Probe](../src/probe.ts), [isolated Codex controller](../scripts/probe-codex.mjs), pinned lockfile and tests. Fresh signed-in pairs pass a separate test. Existing chats remain ineligible. |
| 1 · scope | [Scope](../src/scope.ts) and [scope regressions](../tests/scope.test.ts) cover directories, linked trees, clones, branches, submodules and escapes. |
| 2 · ownership | [Config](../src/config.ts), [IPC](../src/ipc.ts), [registry](../src/registry.ts) and [service](../src/service.ts) implement the local boundary. The [call gate](../src/managed/gate.ts) binds live requests to a fresh pair. |
| 3 · storage | [Inbox](../src/inbox.ts), [store](../src/store.ts), [schema](../migrations/001-inbox.sql) and [policy](../migrations/002-policy.sql). Fresh databases only. |
| 4 · MCP | [Server](../src/mcp.ts), [protocol tests](../tests/mcp.test.ts) and [SDK client](../tests/sdk.test.ts). Both protocol generations checked. |
| 5 · discovery | [Directory](../src/find.ts) and redacted inventory readers. Live provider queries remain disconnected. |
| 6 · exchange | [Broker](../src/broker.ts), [demo](../tests/demo.ts) and [playground](../tests/playground.ts). Four simulated clients plus [two signed-in roots](../src/managed/exchange.ts), two directions, no native cues. |
| 7 · Codex attention | [Queue preview](../src/adapters/codex.ts) and [durable attempts](../src/attention.ts). Simulated delivery only. |
| 8 · Claude attention | [Stream model](../src/events.ts). No advertisement, subscription, polling, Monitor or replay in the executable. |
| 9 · operations | [CLI](../src/cli.ts), backup and lock tests, [managed preview](../src/managed/preview.ts), [CI definition](../.github/workflows/check.yml). Personal [skill installer](../scripts/install-skills.mjs). See the [current CI workflow](https://github.com/Raoof128/tandem-relay/actions/workflows/check.yml) for later builds. |

## 10. Setup, verification and rollback

Start with the [quick start](../README.md). To inspect the empty local service separately, use a disposable home in a shell. This creates private state only. It never configures a vendor.

```sh
export RELAY_HOME="$(mktemp -d /tmp/rr.XXXXXXXX)"
node dist/src/cli.js init
node dist/src/cli.js check
node dist/src/cli.js serve
```

The broker prints `ready`. In a second terminal set the same absolute `RELAY_HOME` before running the CLI. The playground creates its own independent temporary broker. Use `sessions`, `pending` and `doctor` to inspect the selected service. An empty broker has no sessions. The CLI alone cannot enrol stock vendor chats.

- Use `trust <git-path>` only for an approved checkout. A plain folder requires `--directory`. Use `bridge <tree> <tree> on` for a specific wider grant and `off` to withdraw it.
- Use `inbox <mailbox>`, `sent <mailbox>` and `show <message>` with full IDs. Operator lists show at most 50 recent rows. Show verifies both worktrees and the body deadline.
- Use `hold`, `refuse`, `release`, `offline` or `revoke` with the full mailbox ID. Revoke is permanent for that identity in this prototype. Release requires fresh enrolment. `pause` fences current clients across the service. `resume` allows new approvals.
- Stop with Ctrl-C. With the service stopped, use `check` and `backup`. Backup uses SQLite's backup API and verifies a new private snapshot. Preserve a damaged database and sidecars together. Inspect a recovered copy in isolation. No automatic overwrite, destructive reset or legacy migration is available.
- The [personal installation](supervised.md) has three dedicated directories. No global MCP settings need reverting. The default state path, if explicitly initialised, is under Application Support on macOS or XDG state on Linux. Preserve any mailbox until its owner decides to remove it.

## 11. Verification and remaining risks

The [test log](evidence/mac-check-0.2.txt) records the new suites and the separate supplied contract. [Concurrency](../tests/concurrency.test.ts) covers 100 identical submissions from two processes, one stored audit event, two competing decisions and recovery after a killed broker. [Recovery](../tests/recovery.test.ts) covers exits immediately before and after commit, a real SQLite page-limit error and restoration using a snapshot. [Policy tests](../tests/policy.test.ts) cover 200 directed sends through the broker core, a 100-message burst under an advancing clock and retention. The four-process end-to-end demo is a smaller independent exchange.

[Measured timings](evidence/benchmark.json) cover 1,000 warm in-process samples after 50 warmups on this Mac. The benchmark uses an advancing policy clock and measures real elapsed time. It excludes target lookup, permit issuance, IPC, process launch, user decisions and model latency. Native dispatch timing remains unknown. Process-death checks cannot establish power-loss resilience.

To attach existing project chats, require both hosts to establish a trusted account and root per call through clear, fork, reconnect, approval cancellation, child calls and sleep. A fresh signed-in pair has passed in both directions. Existing multi-session projects need independent verification with real decoys. Test idle features individually with explicit consent only after manual delivery passes. No installed client, desktop surface or hosted workflow inherits a fixture result.

## 12. Research and provenance

The [source review](sources-2026.md) maps the original reference groups to implementation decisions. The original contract passed 48 separate examples in local validation. Its planning archive stays outside this repository. The new code never applies its fixture SQL to a service database.

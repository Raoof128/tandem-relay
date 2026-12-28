# ADR 001 · Own the local mailbox and its authorisation rules

**Accepted for the isolated prototype on 28 December 2026.**

Build a small broker. Both candidates would need an additional service to identify callers, control every read and commit both task revisions together with each message. That service would already have to own the key routing decisions. A second store would add difficult recovery cases when only one write succeeds.

## Evidence and limits

The review compared both public interfaces with the same four-session scenario used by the [offline demo](../../tests/demo.ts). The source and licence checks used 16 files fetched into a temporary directory. Their Git blob IDs matched the pinned trees. Both revisions precede the plan’s 26 December cutoff.

| Candidate | Revision and licence | Platforms documented by the project |
| --- | --- | --- |
| [Hardline MCP](https://github.com/sushiHex/hardline-mcp/tree/48f288a34d037a88ffb18e2e5fbd2802b47032fb) | [`48f288a34d037a88ffb18e2e5fbd2802b47032fb`](https://github.com/sushiHex/hardline-mcp/commit/48f288a34d037a88ffb18e2e5fbd2802b47032fb) · 25 Dec · [MIT](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/LICENSE) | [Python stdio setup](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/README.md#L19-L54) on macOS, Linux and Windows. The Windows reconnect bridge is separate. |
| [Agent Intercom](https://github.com/october-dev/agentintercom/tree/6745d10666851b98070b354752e4e9ffe423b8a4) | [`6745d10666851b98070b354752e4e9ffe423b8a4`](https://github.com/october-dev/agentintercom/commit/6745d10666851b98070b354752e4e9ffe423b8a4) · 21 Dec · [Apache 2.0](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/LICENSE) | [General CLI](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/docs/installation.md#L9-L33) for macOS, Linux and Windows. [Native wake launchers](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/docs/connect-sessions.md#L143-L186) target macOS, Linux and WSL. |

This was a static compatibility review. The documented contracts already rule out thin adapters. No upstream package was installed, run, benchmarked or incorporated. Restart, revocation, delivery and macOS behaviour remain untested for both upstreams.

## Same scenario, different guarantees

Assume two Codex threads A and D and two Claude sessions B and C, all named Auth in the same checkout. Only B should see a question from A. B's reply must fail if either task changes.

| Check | Hardline MCP | Agent Intercom |
| --- | --- | --- |
| A and D share a transport | [Lane ownership](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/docs/messaging.md#L20-L57) can follow a declared name, environment value or parent process. A named lane can change hands before a reply. | The [connector](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/docs/connect-sessions.md#L95-L118) treats a shared process as one identity. Replacing a stable execution does invalidate its predecessor. |
| C knows the message ID | [`peek` and `history`](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/hardline_mcp/server.py#L2062-L2125) intentionally allow recovery across lanes. Restricting who can acknowledge a message still leaves a body visible. | An [execution credential](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/spec/0.1/mcp.md#L9-L30) scopes the tools. To distinguish two chats using one credential, Relay would need to supply a separate identity layer. |
| B lists, reads, decides and reports completion | [`inbox`](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/hardline_mcp/server.py#L1064-L1102) normally acknowledges eligible returned items. Disabling that option permits explicit read acknowledgement. | [`check_inbox`](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/spec/0.1/mcp.md#L33-L53) commits delivery and separates acknowledgement. Relay also needs a metadata-only listing, a body fetch and distinct decision and outcome receipts. |
| A retries after reconnect or changes task before B replies | The [send signature](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/hardline_mcp/server.py#L993-L1008) lacks a caller retry key and a parent reference. | The [messaging guide](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/docs/cli-messages.md#L15-L42) documents keys, receipts and parent IDs. Neither candidate documents an atomic reply check against both participants’ original task revisions and current checkout grants. |
| Claude clears or Codex reconnects | [Notification routes](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/docs/inbox-signals.md#L35-L58) can use a native session file or channel previews. [Busy-turn steering](https://github.com/sushiHex/hardline-mcp/blob/48f288a34d037a88ffb18e2e5fbd2802b47032fb/docs/inbox-signals.md#L98-L110) is optional. Relay excludes all three. | [Existing-session attachment](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/docs/installation.md#L59-L86) is supported. The guide identifies stale Claude subprocess IDs after clear and calls for a dedicated connection per Codex thread. [Attachment code](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/cmd/agentintercom/session_attach.go#L47-L86) binds a notification destination to an execution. The caller still needs proof on each tool invocation. |

## Useful precedents

Keep Intercom’s [explicit resolution of uncertain wakes](https://github.com/october-dev/agentintercom/blob/6745d10666851b98070b354752e4e9ffe423b8a4/docs/connect-sessions.md#L158-L175) and Hardline’s single outstanding reminder as design references. Six secondary project guides informed test selection. These are maintainer descriptions from changing branches.

- [Agent Sessions](https://github.com/cavi-ai/agent-sessions/blob/main/docs/agent-sessions/source/pages/guides/messaging.md) separates recent records from live availability. [Peer Bridge](https://github.com/hademenhusky/codex-claude-peer-bridge) uses exact project pairs. Test both filters and concurrent same-title pairs.
- [Sora’s incident report](https://github.com/Sora-bluesky/agent-bridge/blob/main/README.md) describes an unrelated project claiming a role-addressed reply in August 2026. Require a wrong-project decoy in addition to same-checkout decoys.
- [Agent Bridge MCP](https://github.com/vstratful/agent-bridge-mcp) documents Linux and WSL 2. [AgentBridge](https://github.com/raysonmeng/agent-bridge) describes launch defaults that relax prompts. Qualify the Mac separately with ordinary permission settings.
- [MCP Agent Mail Rust](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) uses temporary file reservations. Keep editing claims advisory and private mailbox data outside the checkout.

Reconsider reuse when a pinned public interface supports recipient-only body access, independent root verification on shared transports, both task revisions, checkout isolation, durable retries and separate decisions. Then run both directions in disposable profiles with wakes disabled, repeat after process death and revocation, and qualify each optional notification route independently.

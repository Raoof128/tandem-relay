# Interactive desktop pairing in 0.4.0

> This historical guide uses model-issued shell commands. [Automatic text delivery in 0.5.0](automatic.md) removes the per-leg approvals.

**Tandem Relay 0.4.0 · macOS · 28 December 2026**

Use an existing local Codex thread and the **Code** tab in Claude Desktop, with **Local** selected. Both conversations need the same working folder and permission to run the installed relay. Claude Chat, Cowork, cloud and SSH environments are outside this route. Pairing lets a turn on either provider share the selected question and reply with the other provider. Each can consume subscription usage. The relay does not copy entire chat histories.

## Set up once

1. Open the two intended project chats. Finish any pending approvals. In Claude Desktop, send one normal turn if the local session is still starting. To bring a closed CLI conversation into the local Code tab, run `claude --desktop --resume "$CLAUDE_ID"` in an interactive terminal in its original folder.
2. In a terminal in the shared folder, list the exact IDs. Check the two selected IDs against their conversations. Never pick by title or recency.

```sh
TANDEM="$HOME/.local/share/tandem-relay/0.4.0/dist/src/tandem.js"
node "$TANDEM" doctor
node "$TANDEM" conversations
node "$TANDEM" pairs
```

3. Set `CODEX_ID` and `CLAUDE_ID` to the two full UUIDs. Use the following command. Keep the returned pair ID as `PAIR`. To change a route, finish or cancel pending work and unpair the old binding first.

```sh
node "$TANDEM" pair --codex "$CODEX_ID" --claude "$CLAUDE_ID" \
  --codex-desktop --watch-claude
```

4. In the paired Claude Desktop Code conversation, enter `/tandem-relay Arm this inbox and finish this turn.` Check `node "$TANDEM" pairs` for `codex_route` equal to `desktop` and a future `watch_until`. A new Stop event automatically replaces the previous watch. The timer shown by `pairs` is the next lease expiry, renewed every 30 seconds while idle.
5. In Codex, try `$tandem-relay Ask the paired Claude conversation what makes a retry safe. Return the answer here.` In Claude, try `/tandem-relay Ask the paired Codex conversation for an example of a retry key. Return the answer here.` Use one exchange at a time. For detached delivery, use the [background send instructions](existing.md#send-in-the-background).

## When delivery pauses

| Observation | Next check |
| --- | --- |
| Codex cue was submitted but the job is still `notified` | Keep the enrolled desktop thread loaded. The default local daemon and the desktop app have separate views of the same queue. Only a read proves the app processed the cue. Avoid a second writer or a second send. |
| Codex cannot pair | Check the standard local daemon, selected account, root, pending native queue and client versions. A CLI that owns the chat directly uses [the socket route](existing.md#choose-the-right-route). |
| Claude is waiting for permission | Review the specific action. Manual mode can require approval for reading, answering and acknowledging. This release leaves app permissions unchanged. |
| The watch is missing | A wake consumes one registration. Check again after the turn finishes. If the client was restarted, the session cleared, or the Mac slept through the lease, invoke the skill again. |
| A client is text-only | Use a conversation with normal tool access. A client that cannot execute the relay may see a cue without being able to fetch the question. |

To stop, run `node "$TANDEM" unpair --pair "$PAIR"`. Revocation removes the watch and fences pending work. A previously queued fixed cue can still appear. The relay will reject a fetch for a revoked pair. The notice carries no peer message body. A submitted provider turn cannot be retracted.

## Watch lifetime

The old four-minute cutoff is gone. An idle watcher renews a two-minute lease and exits when replaced, revoked or separated from its parent. On a subsequent Stop, Claude can report that a hook is already active. The relay still requires a newly reserved delivery, so a Stop alone cannot generate a message or a model turn. Each wake consumes one leg of a job. Acknowledging the answer ends the exchange.

The host still controls background execution. The configured per-hook timeout is 2,147,483 seconds (about 24.9 days) to stay within signed 32-bit milliseconds. Each new Stop starts a new hook. An isolated [CLI probe](evidence/hook-loopback-0.4.json) observed a host hold after eight consecutive automatic continuations without tool use. The desktop exchange uses tools. Tandem leaves native limits intact. A **job** still expires after 15 minutes. See [rate limits and data storage](existing.md#storage-and-safeguards).

## What passed

The live desktop run used Codex in ChatGPT for Mac 26.1218.51550 and Claude Desktop 19.46022.0 with a local Code session. The local helper CLIs were Codex 0.180.0 and Claude Code 2.1.358. Both saved test conversations were loaded into the desktop apps before pairing. Claude first recalled the planted synthetic code from its earlier CLI turn. The desktop test sent fresh challenges from the local test runner. Both apps ran the installed relay commands in their own enrolled conversations.

| Test | Result |
| --- | --- |
| Claude → Codex → Claude | Codex woke, read the question and returned the exact token. Claude woke, read the reply and acknowledged it. |
| Codex → Claude → Codex | The same Claude session woke again without another arm, answered and returned the token. Codex woke, read the answer and confirmed receipt. |
| Duplicate and watcher checks | The test reused the same key for each question and got its original job ID. After each exchange, a fresh watcher nonce replaced the previous nonce. |
| Idle CLI test | After 245.432 seconds with no messages, both legs passed in each direction. One initial arm and two automatic rearms were observed. |

[Desktop event log](evidence/desktop-0.4.txt) · [Assertions](evidence/desktop-0.4.json) · [CLI idle test](evidence/open-soak-0.4.json) · [Implementation sources](sources-2026.md#local-desktop-support-in-040)

The desktop test used one-time approvals for Claude’s two reads, answer and acknowledgment. No permission rules were saved. The CLI idle test ran unattended with narrowly scoped test tools. An [earlier desktop attempt](evidence/desktop-text-only-0.4.txt) reached a text-only Codex test thread which declined execution. That pair was revoked. The successful pair used a regular local test thread. All test pairs were removed. The test histories may remain visible.

## Reproduce the desktop check

The [desktop harness](../scripts/test-desktop-pair.mjs) is for dedicated, disposable test conversations only. Running it incurs live usage. From a built source checkout, prepare an empty private folder.

```sh
SOURCE="$PWD"
BASE="$HOME/.local/share/tandem-relay/verification"
mkdir -p -m 700 "$BASE"
TEST_DIR=$(mktemp -d "$BASE/desktop-XXXXXX")
cd "$TEST_DIR"
```

Open a local test chat in each app in that exact directory. In each, request the following setup and let the initial turn finish.

> This is a synthetic Tandem Relay test. Wait for the enrolled inbox cue. Only then use the installed tandem-relay skill to receive the message. For a question in the form PING TOKEN, answer with PONG TOKEN, copying the token exactly. For a reply, acknowledge its exact job ID. Do not perform any other action. Respond READY now.

Follow the pairing steps above. Arm the Claude skill once. Set the UUID variables and `PAIR` in the same terminal. Create a private test marker and run the test.

```sh
node -e 'require("node:fs").writeFileSync(".verification",JSON.stringify({cwd:process.cwd(),codex:process.argv[1],claude:process.argv[2]}),{flag:"wx",mode:0o600})' "$CODEX_ID" "$CLAUDE_ID"
node "$SOURCE/scripts/test-desktop-pair.mjs" --live "$TEST_DIR"
node "$TANDEM" unpair --pair "$PAIR"
```

Verify `verified` is true and both runs show `acknowledged` and `watchReplaced`. Review only the synthetic test operations if permissions are requested. Unpair even if the test exits early.

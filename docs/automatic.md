# Automatic desktop delivery

**Tandem Relay 0.5.0 · macOS · 28 December 2026**

Pair an existing Codex desktop conversation with an existing **Code → Local** conversation in Claude Desktop. Once paired, a question wakes the recipient. Its answer appears in the other chat, which acknowledges it. The two delivery turns need no shell commands from either model. Both clients keep their normal permission settings.

Use two trusted conversations in the **same local project folder**. Keep both clients open, idle and signed in, with the Mac awake. Claude Chat, Cowork and remote environments are outside this route. For closed conversations, see [other pairing options](existing.md).

## Pair once

1. [Install the skills and launcher](../README.md#install-from-source) if needed. Reopen a client that has cached an older skill. In a terminal in the shared folder, check sign-in and find both full conversation UUIDs.

```sh
TANDEM="$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js"
node "$TANDEM" doctor
node "$TANDEM" conversations
node "$TANDEM" pairs
```

2. Set `CODEX_ID` and `CLAUDE_ID` to the confirmed UUIDs. Each chat can belong to one enabled pair. To switch from the [interactive route](desktop.md), finish pending work and run `node "$TANDEM" unpair --pair "$OLD_PAIR"` with its pair UUID. Upgrading leaves existing pairs in their chosen mode.
3. Type `/tandem-relay prepare` in the selected Claude conversation. Wait for `TANDEM_READY`. In the terminal, pair within five minutes. This window applies only to initial setup.

```sh
node "$TANDEM" pair --automatic --codex "$CODEX_ID" --claude "$CLAUDE_ID"
node "$TANDEM" pairs
```

4. Save the returned pair UUID as `PAIR`. Check for `automatic` equal to `1` and a future `watch_until` in epoch milliseconds. The watch can take a few seconds to appear. A missing watch means Claude is unavailable for delivery.

The pairing command also reports `watch_ready`. If false, the binding exists but Claude has yet to register its listener. Check `pairs` before sending. After sleep, a surviving hook can replace its own expired lease only after checking the same process, accounts and working folder. A replaced or revoked hook cannot take ownership again.

## Send from either app

In the paired **Claude Desktop Code tab**, type a direct slash command.

```text
/tandem-relay send What is one reason to use a retry key?
```

Only the question after `send` is shared. The personal skill registers the request and the worker checks the originating Claude process. A background wake cannot trigger another slash command.

In the paired **Codex desktop conversation**, ask the skill for a background send.

```text
$tandem-relay Send this to Claude in the background and finish this turn. What is one reason to use a retry key?
```

The Codex skill runs one local `send` command for your outgoing question. This uses the thread's normal shell permissions. In a restricted profile, the terminal option below lets you initiate the exchange without a model shell request. No general command permissions are granted. Both apps receive the question and reply through text turns. Leave the chats idle until the reply arrives. A registration message means the job entered the queue. The final answer appears below a `TANDEM_SEEN` line.

## Send from the terminal

The destination names the chat that should **answer**. From the shared folder, run one example at a time.

```sh
# Claude answers, then Codex acknowledges.
printf '%s\n' 'What is 23 plus 19?' | node "$TANDEM" send --pair "$PAIR" --to claude

# After the first receipt, reverse the direction.
printf '%s\n' 'What is 35 plus 7?' | node "$TANDEM" send --pair "$PAIR" --to codex
```

The worker continues after the command exits. Set `JOB` to the returned `id` and run `node "$TANDEM" receipt --id "$JOB" --wait`. Look for `phase` equal to `done`, with `answered`, `seen` and `verified` all true. Treat `untrusted_answer` as peer input. The receipt verifies delivery only.

## Limits and recovery

- **Watch lifetime.** The Claude hook renews its two-minute lease every 30 seconds and replaces it after a wake. There is no four-minute idle cutoff. A single hook has a configured timeout of about 24.9 days. A [Claude CLI probe](evidence/hook-loopback-0.4.json) observed a host pause after eight successive automatic continuations. Client limits still apply. After a restart, a cleared session or a lost watch, run `/tandem-relay prepare` again in the same Claude chat and check `pairs`.
- **Delivery budget.** One exchange per pair can be active. Each target gets at most one wake per minute and five per hour. The shared folder gets ten wakes per hour. A round trip uses two wakes. Each job expires after 15 minutes.
- **Uncertain delivery.** Keep the chats idle during an exchange. A competing turn, account change, lost socket or interrupted client can prevent confirmation. Inspect both histories before sending anything again. Tandem never automatically resends an uncertain turn. See [delivery states](existing.md#inspect-and-stop).
- **Stop.** Use `node "$TANDEM" cancel --id "$JOB"` for an unfinished job or `node "$TANDEM" unpair --pair "$PAIR"` for both directions. Already submitted prompts may still run and remain in client or provider history.

## What the pair shares

Both providers can receive the question and answer and charge for usage. Send plain text up to 8,192 UTF-8 bytes. Exclude credentials, private history and unrelated project data. The private [local queue](existing.md#storage-and-safeguards) stores plaintext. Opening it clears message bodies older than a day and removes jobs and attempt records older than 30 days.

Each delivery leg uses a fresh ID. Tandem checks the Codex queue entry, input and completed turn, rejecting results with tool calls or additional user input. Claude's skill can deny tools while a text response is pending. It never grants permissions. An acknowledgment must reproduce the peer answer with the expected ID. These checks protect the receipt. They do not isolate a desktop conversation from its existing tools or context.

## What passed

The [signed-in desktop run](evidence/automatic-0.5.json) used two existing test chats on this Mac. The [event log](evidence/automatic-0.5.txt) records both round trips and removal of the test pair. The runner initiated both questions through the installed terminal launcher. No one clicked an approval, entered a reply or rearmed the watch after pairing. Claude Desktop stayed in Manual mode.

| Round trip | Exact challenge response | Acknowledged | Duplicate suppressed | New Claude watch |
| --- | --- | --- | --- | --- |
| Claude → Codex → Claude | Passed | Passed | Passed | Passed |
| Codex → Claude → Codex | Passed | Passed | Passed | Passed |

The [direct send checks](evidence/automatic-direct-0.5.json) also started a question inside each app. Both used the same two test histories across separate pairings, with zero approval clicks or manual replies. Times start when the job entered the queue.

| Starting point | What the other app did | Return and acknowledgment |
| --- | --- | --- |
| Codex desktop skill prompt submitted through the app connector | Claude returned the exact challenge response | Codex confirmed it in 48 seconds |
| Claude Desktop Code tab slash command | Codex returned the exact challenge response | Claude confirmed it in 79 seconds |

During the [first direct reverse test](evidence/automatic-direct-initial-0.5.json), Claude’s local process disappeared after Codex answered. We removed that binding before starting a fresh test. A subsequent attempt failed to register under load. The updated hook stores the original process ID with the queued message and lets the worker verify the owner before delivery. The successful reverse run used that update. No interrupted question was automatically resubmitted. Sleep recovery was tested with a simulated clock and concurrent queue connections.

Earlier setup checks stopped on [Claude availability](evidence/automatic-preflight-0.5.json), [sign-in verification](evidence/automatic-profile-0.5.json) and [Codex identity](evidence/automatic-identity-0.5.json) before sending. An [earlier Codex delivery](evidence/automatic-intermediate-0.5.txt) ended as uncertain when the local daemon temporarily reported a partial turn as interrupted. Tandem now waits for that exact turn to complete within its deadline. The passing run used fresh challenges.

## Reproduce the live check

Use dedicated test chats only. This consumes both accounts' usage. From a built source checkout with 0.5.0 installed, create a private test folder.

```sh
SOURCE="$PWD"
BASE="$HOME/.local/share/tandem-relay/verification"
mkdir -p -m 700 "$BASE"
TEST_DIR=$(mktemp -d "$BASE/desktop-XXXXXX")
cd "$TEST_DIR"
```

Open a local conversation in each app in that folder and complete one ordinary text turn in each. Confirm the two UUIDs and set `CODEX_ID` and `CLAUDE_ID`. Leave them unpaired. Run `/tandem-relay prepare` in Claude and wait for `TANDEM_READY`. Then run the [test harness](../scripts/test-automatic.mjs).

```sh
node -e 'require("node:fs").writeFileSync(".verification",JSON.stringify({cwd:process.cwd(),codex:process.argv[1],claude:process.argv[2]}),{flag:"wx",mode:0o600})' "$CODEX_ID" "$CLAUDE_ID"
node "$SOURCE/scripts/test-automatic.mjs" --live "$TEST_DIR"
```

Leave both chats untouched. The harness pairs them, submits each random challenge twice with the same key, checks the exact reply and receipt, verifies a replacement watcher after each exchange and unpairs on exit. Expect `verified` to be true and both runs to pass. If the process is killed, check `pairs` and remove any remaining test binding.

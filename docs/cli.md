# Command reference

Use the installed launcher in the working folder shared by the two conversations. Run [installation](../README.md#install-from-source) once. When using a different terminal, set the path again.

```sh
TANDEM="$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js"
node "$TANDEM" --help
```

Use the complete UUIDs returned by the launcher. `CODEX_ID` and `CLAUDE_ID` identify conversations, `PAIR` identifies the binding and `JOB` identifies one exchange. The working folder is part of the binding.

## Discover and pair

| Command after `node "$TANDEM"` | Result |
| --- | --- |
| `doctor` | Checks installed versions and sign-in without a model turn. |
| `conversations` | Lists eligible local conversation IDs for this folder. Check for truncation. |
| `pairs` | Lists enabled bindings, route, Claude watch expiry and any pending job. |
| `pair --codex UUID --claude UUID` | Pairs two closed, idle conversations. Choose the flags below for open clients. |
| `unpair --pair UUID` | Disables both delivery directions and fences unfinished work. |

| Pair flag | Endpoint behavior |
| --- | --- |
| `--automatic` | Both local desktop clients. In the intended Claude Code tab first run `/tandem-relay prepare`. Check `watch_ready` after pairing. |
| `--codex-desktop` | Interactive Codex desktop route. A fixed cue requests an inbox check. |
| `--codex-socket default` | Open Codex CLI owned by the local daemon. Supply the owning private socket's absolute path in place of `default` for a custom endpoint. |
| `--watch-claude` | Interactive Claude Code watcher. Invoke the skill in the paired chat and let its turn end. |

Automatic mode already selects both desktop endpoints. Use the [pairing guide](existing.md) for mixed and interactive routes. Repeating an identical registration returns the same pair. Unpair before changing its mode or endpoint.

## Send a question

The `--to` argument names the answering chat. Supply plain UTF-8 on standard input, at most 8,192 bytes. Keep secrets and private conversation history out of it. Use one job per pair at a time.

```sh
KEY=$(node -p 'require("node:crypto").randomUUID()')
node "$TANDEM" send --pair "$PAIR" --to claude --key "$KEY" <<'QUESTION'
What is the difference between a retry and a replay?
QUESTION
```

- Omit `--key` to let Tandem generate one. Keep the key and the job UUID. A matching key and identical request return the original job. A changed payload conflicts. A duplicate cannot restart an uncertain attempt.
- Use `--to codex` for the other direction. Only an automatic pair invoked from its exact sending root can omit `--pair`.
- `--wait` waits in the operator terminal for a terminal state. Without it, the worker continues after the command exits.
- `--return-here` returns the answer through an enrolled sender's current tool call. It requires sender identity and cannot be combined with `--wait`. Omit both flags for the usual [desktop exchange](automatic.md#send-from-either-app).

## Inspect or stop a job

```sh
node "$TANDEM" receipt --id "$JOB"
node "$TANDEM" receipt --id "$JOB" --wait
```

A completed desktop receipt has the following shape. Identifiers and message text are illustrative. The initial send also returns the retry key.

```json
{
  "id": "<job UUID>",
  "pair": "<pair UUID>",
  "to": "claude",
  "phase": "done",
  "step": "reply",
  "answered": true,
  "seen": true,
  "verified": true,
  "return_route": "conversation",
  "untrusted_answer": "A retry repeats a request after an uncertain result."
}
```

`answered` means an answer was recorded. `seen` means the other conversation acknowledged it. With `return_route` set to `caller`, the calling tool receives the answer directly and `seen` can stay false. A verified receipt says nothing about factual accuracy.

| Command | Use |
| --- | --- |
| `receipt --id UUID` | Inspect the last confirmed state. A failed delivery may include a reason. |
| `recover --id UUID` | Restart a worker only for a job still in `queued`, before the next reservation. |
| `cancel --id UUID` | Stop one unfinished exchange. Already submitted turns may finish. |
| `unpair --pair UUID` | Disable future sends and stop the listener for this binding. |

For `uncertain`, `expired` or missing receipts, use [troubleshooting](troubleshooting.md). Do not interpret a nonzero exit as proof that nothing reached a provider.

## Other commands

`demo` uses simulated clients. `ask --to claude` and `ask --to codex` take one question from stdin and create a fresh signed-in pair. `verify` runs a new challenge each way, or takes one `--to` option. `verify-existing` creates persistent test sessions and resumes them. These live tests can incur usage.

The interactive skill uses `receive`, `answer` and `ack` on older routes. The launcher reserves `worker`, `watch-claude`, `submit-claude` and `guard-claude` for its own processes and hooks. Automatic desktop turns do not require manual inbox commands.

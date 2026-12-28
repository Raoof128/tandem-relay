# How a desktop exchange works

Tandem Relay uses two independent pieces of local state. The **pair** selects the conversations and the **job** tracks one question and one reply. Each job has at most two delivery attempts, one per direction. The clients own their sessions throughout.

## A question from Claude to Codex

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant Q as Local queue
    participant W as Worker
    participant X as Codex desktop
    C->>Q: Direct skill command with question and prompt ID
    C->>W: Start worker with job ID
    W->>Q: Reserve the question
    W->>W: Verify accounts, folder and initiating process
    W->>X: Queue a text turn with an attempt ID
    X-->>W: Completed answer for the exact submission
    W->>Q: Store the answer and schedule its return
    C->>Q: Scoped listener claims the return
    Q-->>C: Answer and new attempt ID
    C->>Q: Stop hook confirms the exact reply
    Q-->>C: Record receipt and renew the listener
```

In the other direction, Codex registers a background question using the installed launcher. The Claude listener claims the first leg, receives the text and returns its answer through the Stop hook. A new worker posts the return to Codex. The final Codex turn must match the queued input and the returned text.

## What owns each decision

| Component | Responsibility |
| --- | --- |
| [Launcher](../src/tandem.ts) and [commands](../src/existing/commands.ts) | Validate CLI input and select the pair. No title matching or implicit switch between live and saved routes. |
| [Delivery](../src/existing/delivery.ts) | Check client versions, profiles, working folder and session ownership. Spawn a detached worker with a job ID and a limited environment. |
| [SQLite queue](../src/existing/queue.ts) | Store bindings, jobs, source process IDs, reservations, retry fingerprints and renewable listener leases. |
| [Automatic protocol](../src/existing/automatic.ts) | Quote untrusted text, assign an attempt ID and require a matching answer or a verbatim receipt. |
| [Codex adapter](../src/existing/codex-cue.ts) | Check the Unix endpoint, account and exact conversation. Correlate the queued submission with a completed native turn. |
| [Claude commands](../src/existing/claude-commands.ts) and [listener](../src/existing/claude-watch.ts) | Distinguish a direct user command from a notification, guard pending text responses and rearm the session after completion. |

## Failure behavior

A unique active-job constraint serializes work for each pair. A retry key identifies the original request. A separate reservation per leg commits before any delivery. That ordering favors a visible uncertain result over a second copy when a process dies after submission.

- A job can move from `queued` to `watching` while it waits for a Claude listener. An open listener renews every 30 seconds. A replaced lease cannot claim work.
- `running` indicates a durable reservation. `notified` means an open chat was offered a delivery. Neither establishes that the chat answered.
- An accepted answer schedules the return. Only the matching acknowledgment finishes a normal desktop job. A receipt never starts another exchange.
- A worker can wait for a partially written Codex turn to finish. It rejects a different turn, changed user input or a result that includes a tool call. The client can already have acted before this check.
- Cancellation or revocation prevents future queue transitions. Native prompts already accepted by a client may still complete. Inspect both histories after an uncertain result.

See the [security model](security.md) for the local trust boundary and the [recovery guide](troubleshooting.md) for operator actions.

## Other execution paths

[Saved clients](existing.md) resume the chosen idle IDs under restricted turn settings. The [temporary launcher](supervised.md) starts fresh sessions. The [offline broker](relay-v3.md) is a separate MCP implementation used for isolation and protocol experiments. The desktop queue does not require a global MCP server, a hosted relay or a login service.

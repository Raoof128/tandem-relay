# Troubleshooting Tandem Relay

**Check the existing job before sending again.** A missing reply can mean that the other chat answered and only the acknowledgment is outstanding.

## Find the last confirmed step

Open a terminal in the project root shared by both conversations. These checks do not start a model turn.

```sh
TANDEM="$HOME/.local/share/tandem-relay/0.5.0/dist/src/tandem.js"
node "$TANDEM" doctor
node "$TANDEM" pairs
node "$TANDEM" conversations
```

`doctor` checks the clients and sign-in. Its `exchange` field reads `untested` by design. Use the job UUID returned by `send` or the `pending_id` from `pairs` as `JOB`.

```sh
node "$TANDEM" receipt --id "$JOB"
```

Check `step`, `phase` and any `reason`. When `step` is `reply`, Tandem already has the answer. A completed automatic exchange has `phase` equal to `done` and `answered`, `seen` and `verified` all true.

| Symptom | Next action |
| --- | --- |
| `PAIR_BUSY` or `running` | One exchange can run per pair. Leave both chats idle and follow the current job with `node "$TANDEM" receipt --id "$JOB" --wait`. |
| `queued` | Allow for the one-minute cooldown per target. If the worker failed to start and the job is still queued, run `node "$TANDEM" recover --id "$JOB"`. This starts a worker for the existing job. Stop if it reports `ALREADY_DISPATCHED`. |
| `watching` | Claude must pick up this delivery. Check the listener as described below. Restoring it can release pending mail immediately. |
| `notified` | The wake was issued. Allow the turn to finish. On an automatic pair, do not issue `receive`, `answer` or `ack` manually. |
| `uncertain`, `CODEX_CUE_UNCERTAIN` or `UNCONFIRMED_RECEIPT` | Inspect both histories. A turn may have run even if the relay could not confirm it. Do not replay the job or try a different route automatically. |
| `expired` or `cancelled` | The job has stopped. Check both histories before initiating anything new. Jobs expire after 15 minutes. `RATE_LIMITED` means the rolling budget of five wakes per target or ten per project in one hour was reached. |

## Claude stopped listening

In `pairs`, look for `automatic` equal to `1` and a future `watch_until` timestamp in milliseconds. A pairing result of `watch_ready: false` means the listener has yet to register. Check again after a few seconds.

After sleep, a surviving hook can reverify the original process and renew its lease. If the watch remains absent, first check for a pending job. [Cancel it](existing.md#inspect-and-stop) if it should no longer run. In the same **Claude Desktop → Code → Local** conversation, enter `/tandem-relay prepare`, wait for `TANDEM_READY` and check `pairs` again. A restarted or cleared session needs the skill loaded again.

For `CLAUDE_OWNER_MISSING` or `CLAUDE_OWNER_DUPLICATE`, confirm exactly one local interactive process owns the intended session. Verify its complete ID and folder before resuming delivery.

## Pairing or sign-in failed

| Error | What to check |
| --- | --- |
| `HOST_MISSING` or `UNTESTED_CLIENT_VERSION` | Verify the [supported client versions and executable locations](../src/managed/hosts.ts). A shell alias cannot supply a missing binary. |
| `CLAUDE_LOGIN_REQUIRED`, `CLAUDE_PROFILE_CHANGED` or `CODEX_PROFILE_CHANGED` | Confirm the intended accounts and workspace in both clients. Repeat `doctor`. Never substitute another account to finish a pending exchange. |
| `SCOPE_UNVERIFIED`, `CLAUDE_NOT_IN_CHECKOUT` or `CODEX_IDENTITY_UNVERIFIED` | Compare `pwd -P` with the project root in each app. Verify both full IDs in `conversations`. A separate worktree or a chat with the same title is a different target. |
| `ALREADY_PAIRED` or repeated relay approval prompts | Inspect `pairs`. An older interactive binding keeps its original behavior. Finish or cancel pending work, unpair the old binding and follow [automatic setup](automatic.md#pair-once). Codex can still request permission to initiate a send. Use the [terminal sender](automatic.md#send-from-the-terminal) instead of granting broad shell access. |

## Upgrading with open sessions

Finish pending work before changing the runtime or Node installation. Run `npm run skills:install` from the reviewed source checkout. The installer pins Claude's hooks to the installing Node executable and preserves recognized older skills. If it reports a different existing installation, inspect the named destination and back up local changes outside the skill directories before moving anything. Keep old runtimes available until old sessions have ended.

Reopen clients that cached earlier instructions. Return to the shared project folder, check `doctor` and `pairs`, then restore the Claude listener if needed. Avoid editing the queue, changing identity variables or weakening file permissions. See [upgrade and removal](security.md#upgrade-and-removal).

Keep IDs, paths, prompts and raw receipts private. For suspected cross-chat delivery or unauthorized activity, [stop delivery](security.md#stop-delivery) and follow the [security policy](../SECURITY.md).

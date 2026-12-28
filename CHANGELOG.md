# Changelog

## 0.5.0 · 28 December 2026

[Published release](https://github.com/Raoof128/tandem-relay/releases/tag/v0.5.0) · [Verification and checksum](docs/evidence/README.md#release-verification)

- Added [automatic desktop delivery](docs/automatic.md). Pair with `--automatic` to receive questions, return answers and acknowledge them without model-issued relay commands on the receiving turns.
- Added Claude Code's direct `/tandem-relay send` command. The worker checks the enrolled Claude process before forwarding. Codex can address its paired Claude session with a single background send.
- Added an explicit watch readiness result. An idle Claude hook can recover after sleep by checking the original owner and rotating its expired lease. A replacement or revoked watch takes precedence.
- Matched Codex queue submissions to exact completed turns, including partial turns that briefly appear interrupted. Fast replies can wait for the initiating turn to finish. Interleaved messages and tool results cannot serve as receipts.
- Verified both round trips on existing local desktop test conversations. The [test runner](scripts/test-automatic.mjs) checks fresh challenges, duplicate suppression, acknowledgments and rearming with no permission clicks. Existing interactive pairings retain their original behavior.
- Published the source archive, SHA-256 manifest, operator and contributor guides, and security policy. Enabled private vulnerability reporting. The release passed all 202 implementation tests on both macOS and Ubuntu.

## 0.4.0 · 28 December 2026

- Added `--codex-desktop` for persistent local threads and verified both directions with Claude Desktop’s local Code tab. The two desktop apps used their existing saved conversation IDs.
- Replaced the four-minute Claude watcher with a renewable lease. A fresh Stop automatically starts the next watch. A stale process cannot take over from its replacement.
- Tested a 245-second idle period and two automatic rearms. Kept approval prompts and per-conversation delivery budgets intact.
- Handled split response blocks from Claude Code using a matched provider request and message ID plus the fully correlated final result.
- Installed the Claude hook with a fixed Node executable for graphical clients. Backed up unmodified previous personal skills during upgrade.

## 0.3.0 · 28 December 2026

- Added explicit pairing of existing local conversations, resumable text turns and a durable background queue with receipts, cancellation and duplicate suppression.
- Added idle wakes through a pinned Codex App Server and a scoped Claude Code Stop hook. Open sessions never fall back to a second writer.
- Updated both personal skills. The installer preserves the old runtime, backs up unmodified 0.2.0 skills and refuses to overwrite custom changes.
- Added [signed-in tests](docs/existing.md#verification) for both directions with closed and open conversations, plus a sender-exit check.

## 0.2.0 · 28 December 2026

- Named the project **Tandem Relay**. Kept existing tool names and broker storage conventions compatible.
- Added the signed-in, temporary two-client launcher, two-way verification, delivery receipts and ordinary text questions. Existing chat attachment remains disabled.
- Added installable Codex and Claude Code skills, offline host discovery checks and a private runtime installer.
- Added call matching, replay and lifecycle checks, targeted negative end-to-end tests and independent broker evidence. See the [supervised guide](docs/supervised.md).
- Changed `npm run test:live` to perform real model turns. Use `node dist/src/tandem.js doctor` for a startup check with no model turn.

## 0.1.0 · 28 December 2026

- Implemented the reviewed inbox design in a separate TypeScript project. Preserved the source kit and SHA-256 manifest.
- Added a foreground Unix broker, SQLite persistence, authenticated IPC, ten MCP tools, an isolated demo and an interactive sandbox.
- Added explicit task confirmation on reconnect, grant retirement, protected pending scans, expiring claims, schema checks, verified backup and delivery deadline reporting.
- Exercised per-call Codex routing with two ephemeral roots. Kept real host access, wake dispatch, project installation and background services disabled.
- Added a [verification guide](docs/relay-v3.md) and [documentation review](docs/sources-2026.md).

# Security policy

Tandem Relay connects two conversations under one trusted local operating system account. A pairing can send text to both model providers and start background turns. Read the [security model](docs/security.md) before pairing chats that have access to private work.

## Report a vulnerability privately

Use [Report a vulnerability](https://github.com/Raoof128/tandem-relay/security/advisories/new) in this repository’s Security tab. If it is unavailable, open a public issue titled **Request for a private security contact** and leave out all technical details. Wait for a private channel before sharing the report.

Include the affected release or commit, operating system, Node and client versions, delivery mode, expected behavior and actual impact. Use a minimal example with invented messages and disposable test conversations. Describe the last confirmed delivery stage.

**Keep sensitive material out of the report.** Omit credentials, conversation and account IDs, local paths, real prompts, raw logs, transcripts, database files and screenshots of personal workspaces. Use placeholders in command examples.

## Scope

Report suspected cross-conversation delivery, disclosure of unrelated content, unauthorized tool permissions, acceptance of a false receipt or continued dispatch after revocation. Include issues in the installer, bundled skills or local storage. Identify the version you tested even if it predates the latest release.

For a routine setup problem, use a public issue with a redacted error code and the relevant client versions.

## If you suspect a live incident

1. [Revoke the affected pair](docs/security.md#stop-delivery) and stop any active turn in each client.
2. Check both conversations for submitted prompts and tool activity. Revocation cannot retract a submitted prompt.
3. If credentials were exposed, revoke or rotate them with the issuing service. Preserve only the minimal evidence needed for a private report.

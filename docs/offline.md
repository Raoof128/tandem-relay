# Offline demo and playground

From a [built checkout](../README.md#install-from-source), run the demo first. No signed-in clients or real conversations are required.

```sh
npm run demo
npm run playground
```

The demo runs unattended. The playground waits for your commands. Both use four **simulated** conversations and a real temporary broker. Both clean up on normal exit.

## Try an exchange

A and D represent Codex. B and C represent Claude. Each session is named Auth. Type one line at a time.

```text
A find
A send B Can you check the refresh tests?
C read 1
B inbox
B read 1
B ack 1 accepted
B reply 1 Refresh tests passed.
A read 2
A ack 2 seen
B ack 1 done
restart
A status 1
quit
```

Expect C to receive `NOT_FOUND`. Only B can read the first message. A receives a distinct reply. The final status still shows the decision and outcome after restart. These reports come from the simulated peer. No command in the message runs.

## What this exercises

The demo creates a temporary SQLite mailbox and drives a local broker through four simulated clients. The sample challenges test exact routing, isolation between identically named conversations, explicit reads, reply linkage and persistence across a restart. The broker runs locally and queues no provider turns.

Use `npm run test:integration` for the automated process tests. See [architecture](architecture.md) for the separate existing-conversation queue and [automatic delivery](automatic.md) for the signed-in route.

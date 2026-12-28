# Tandem Relay documentation

Start with [installation](../README.md#install-from-source). The [offline demo](offline.md) uses disposable data. All live routes require access to both accounts.

## Use the relay

| Guide | When to use it |
| --- | --- |
| [Automatic desktop delivery](automatic.md) | You want answers and receipts in two existing local desktop chats. |
| [Existing conversations](existing.md) | You use saved IDs, terminal clients or a mix of routes. |
| [Command reference](cli.md) | You need a flag, a receipt field or an example. |
| [Troubleshooting](troubleshooting.md) | A session disappeared, a check failed or an acknowledgment is missing. |
| [Security model](security.md) | You are deciding which chats to pair, inspecting stored data or removing an installation. |

## Understand and verify the implementation

- [Architecture](architecture.md) follows an exchange through the worker and both client adapters.
- [Host compatibility](compatibility.md) distinguishes signed-in runs from local protocol tests.
- [Test evidence](evidence/README.md) explains what each record proves.
- [Source review](sources-2026.md) connects the client behavior to its documentation.
- [Reuse decision](adr/001-reuse.md) records the rationale for a local mailbox.
- [Contributing](../CONTRIBUTING.md) covers tests and pull requests. [Security policy](../SECURITY.md) covers private reports.

## Earlier designs

These documents explain prior releases and separate components. For current desktop commands use [automatic delivery](automatic.md).

- [Interactive desktop pairing in 0.4.0](desktop.md)
- [Temporary sessions and live CLI checks in 0.2.0](supervised.md)
- [Broker design and protocol](relay-v3.md)
- [Reminder and dispatch experiments](attention.md)

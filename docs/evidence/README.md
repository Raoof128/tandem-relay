# Test records

The records here contain synthetic test data. A passing desktop run establishes delivery for the tested client versions, accounts and local routes. It cannot guarantee uninterrupted delivery after a client restart or a future update.

| Record | Scope |
| --- | --- |
| [First public CI run](https://github.com/Raoof128/tandem-relay/actions/runs/52201003310) | macOS and Ubuntu each passed 202 implementation tests, 254 link checks, 35 code examples and the offline demo. No provider accounts were used. |
| [Automatic assertions](automatic-0.5.json) and [stage log](automatic-0.5.txt) | One automatic pairing, both directions, repeated keys, exact responses, acknowledgments, replacement listeners and cleanup. |
| [Direct sends](automatic-direct-0.5.json) | A Codex skill request through the app connector and a Claude Desktop slash command. The tests used the same two histories across two pairings. |
| [Initial direct run](automatic-direct-initial-0.5.json) | One verified result and one lost Claude owner. The [desktop report](../automatic.md#what-passed) describes the recovery and separate rerun. |
| [Skill discovery](skills-0.5.json) and [hook probes](native-hook-0.5.json) | Installed clients using a loopback provider, independent of the signed-in tests. |
| [Mac tests](mac-check-0.5.txt) | 202 implementation tests and 48 checks against the original design contract. The separate planning archive remains private. The public build runs the implementation tests and documentation checks. |

Files named after older versions document previous behavior. Historical logs may reference local test paths or commands absent from this checkout. See [compatibility](../compatibility.md) before applying an older result to a current route.

For current reproduction, follow [contributing](../../CONTRIBUTING.md) and the [dedicated desktop procedure](../automatic.md#reproduce-the-live-check). Never commit raw histories, real account details, local identifiers or queue databases.

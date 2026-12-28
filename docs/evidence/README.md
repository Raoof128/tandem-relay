# Test records

The records here contain synthetic test data. A passing desktop run establishes delivery for the tested client versions, accounts and local routes. It cannot guarantee uninterrupted delivery after a client restart or a future update.

## Release verification

On 28 December 2026, [v0.5.0](https://github.com/Raoof128/tandem-relay/releases/tag/v0.5.0) shipped from [`607d852`](https://github.com/Raoof128/tandem-relay/commit/607d852ee2008ab92cd23e7a9fc0e65670e1b32d). All 176 files in the named ZIP matched the tagged tree and its included manifest.

| Check | Result |
| --- | --- |
| `Tandem-Relay-0.5.0.zip` SHA-256 | `1530378befde56fdb583b1164522a7ea1879e6b0df6e673b7f85c98ad6871196` |
| [Release CI](https://github.com/Raoof128/tandem-relay/actions/runs/52201208164) | Each runner passed 202 tests without skips, checked 254 local links and 35 examples, and completed the offline demo. |
| Local clean install | After timeouts under high load, the extracted public build passed with `TANDEM_TEST_JOBS=1 npm run check`. Both skill probes, installer verification and the installed demo passed. |
| [Direct desktop exchanges](automatic-direct-0.5.json) | Codex → Claude → Codex took 48 seconds. Claude → Codex → Claude took 79 seconds. Both returned exact answers and acknowledged them without approval clicks. |
| Cleanup | No enabled test pair, active listener or pending delivery remained. |

The direct checks used separate pairings of the same test conversations. An earlier reverse attempt lost its Claude process. Another failed before registration. See [the desktop report](../automatic.md#what-passed) for the corrections, host limits and rerun. Sleep recovery used a simulated clock.

## Supporting records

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

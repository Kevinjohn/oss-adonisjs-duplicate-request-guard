# Capability coverage

Each row maps a reachable outcome to its story and the conditions under which it can be used. All six stories are retained and reconciled at package source baseline `43175a690a75b2a9dab85a2cf736b3bb41a409cd`. US-GUARD-01 through US-GUARD-03 were updated for the replay policy at `d9b5f7741b16acbd6589833eb54a88e6e0c71655`. “New” would mean newly documented, not newly implemented.

| Story                                             | Action                                                       | Access                                                                                            | Status   | Catalogue |
| ------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | -------- | --------- |
| [US-GUARD-01](US-GUARD-01-execute-command.md)     | Execute once or return the permitted replay result           | Current access and one declared replay policy                                                     | Current  | Existing  |
| [US-GUARD-02](US-GUARD-02-compose-transaction.md) | Compose operation inside a host-owned transaction            | Current access and one replay policy in an active transaction; sequential or properly nested call | Current  | Existing  |
| [US-GUARD-03](US-GUARD-03-authorize-replay.md)    | Recheck current authorisation before returning replay result | Current access plus covered-by-access attestation or replay callback                              | Current  | Existing  |
| [US-GUARD-04](US-GUARD-04-operate-receipts.md)    | Install receipt migration and supported connection           | Application operator                                                                              | Operator | Existing  |
| [US-GUARD-05](US-GUARD-05-prune-receipts.md)      | Remove completed receipts before cutoff                      | Host operator/scheduler                                                                           | Operator | Existing  |
| [US-GUARD-06](US-GUARD-06-recover-transaction.md) | Recover from a lost SQLite transaction                       | Host transaction owner                                                                            | Current  | Existing  |

Public exports mapped: `RECEIPTS_TABLE`, `configure`, and the shared `requestDeduplicator` instance (US-GUARD-04); its `assertSupportedConnection`, `execute`, `executeIn`, and `pruneReceipts` methods; `errors`, named error exports, and the public operation/input/result/options types, including `ReplayRedaction`, also available from the `./types` subpath. The recovery story traces the transaction-lost error and its relationship to a fresh transaction.

The package has no provider, middleware, built-in route, scheduler, or configurable store adapter. The migration-backed SQLite store is covered by US-GUARD-04; direct connection checks and exported errors support the listed actions rather than separate outcomes. Account Kit is an optional host integration, not a guard prerequisite (US-GUARD-02).

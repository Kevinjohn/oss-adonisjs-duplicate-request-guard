# User story catalogue

Source baseline: `43175a690a75b2a9dab85a2cf736b3bb41a409cd` (main; package version 0.5.0). Scope: the current public exports and operation contract, fresh execution and replay, transaction composition, concurrency/nesting failure behaviour, SQLite connection constraints, and pruning. Story status describes availability, not a test result. Tests and examples are outside this source review. Their links identify supporting coverage locations.

The audit changes in US-GUARD-01 through US-GUARD-04 were reviewed at `c9890ef6e1f8ab83492427878cef6af0e5a80edf`.

Replay policy, fresh execution and transaction composition in US-GUARD-01 through US-GUARD-03 were reconciled with merged source at `d9b5f7741b16acbd6589833eb54a88e6e0c71655` and are available in [v0.7.0](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/tree/v0.7.0).

## Index

| Story                                             | Action                                             | Status   |
| ------------------------------------------------- | -------------------------------------------------- | -------- |
| [US-GUARD-01](US-GUARD-01-execute-command.md)     | Run a deduplicated operation once                  | Current  |
| [US-GUARD-02](US-GUARD-02-compose-transaction.md) | Deduplicate an operation inside a host transaction | Current  |
| [US-GUARD-03](US-GUARD-03-authorize-replay.md)    | Reauthorise access before replaying a result       | Current  |
| [US-GUARD-04](US-GUARD-04-operate-receipts.md)    | Install receipt storage                            | Operator |
| [US-GUARD-05](US-GUARD-05-prune-receipts.md)      | Remove completed receipts past the retry horizon   | Operator |
| [US-GUARD-06](US-GUARD-06-recover-transaction.md) | Recover after the transaction ends unexpectedly    | Current  |

## Files

- [Template and maintenance rules](TEMPLATE.md)
- [Roles, interfaces and source map](REFERENCE.md)
- [Capability coverage](COVERAGE.md)
- [Decision gaps](GAPS.md)

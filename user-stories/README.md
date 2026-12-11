# User story catalogue

Reviewed source: `98ae2489dc1e9bd59494ec73303fc0bd59a6f601` (`main`, package v0.11.0). The full review at `323f0d64` covers nine stories across SQLite and PostgreSQL. This release review checked the source delta, reconciled story references with the published documentation and found no changes to the execution, recovery or maintenance flows. Story status describes availability. Test links identify supporting scenarios.

## Index

| Story                                                     | Action                                             | Status   |
| --------------------------------------------------------- | -------------------------------------------------- | -------- |
| [US-GUARD-01](US-GUARD-01-execute-command.md)             | Run a deduplicated operation once                  | Current  |
| [US-GUARD-02](US-GUARD-02-compose-transaction.md)         | Deduplicate an operation inside a host transaction | Current  |
| [US-GUARD-03](US-GUARD-03-authorize-replay.md)            | Reauthorise access before replaying a result       | Current  |
| [US-GUARD-04](US-GUARD-04-operate-receipts.md)            | Install receipt storage                            | Operator |
| [US-GUARD-05](US-GUARD-05-prune-receipts.md)              | Remove completed receipts past the retry horizon   | Operator |
| [US-GUARD-06](US-GUARD-06-recover-transaction.md)         | Recover after a transaction ends unexpectedly      | Current  |
| [US-GUARD-07](US-GUARD-07-recover-pending-receipt.md)     | Recover an orphaned pending receipt                | Operator |
| [US-GUARD-08](US-GUARD-08-check-connection.md)            | Check a connection before guarded work             | Operator |
| [US-GUARD-09](US-GUARD-09-diagnose-receipt-completion.md) | Diagnose a receipt completion failure              | Operator |

## Files

- [Template and maintenance rules](TEMPLATE.md)
- [Roles, interfaces and source map](REFERENCE.md)
- [Capability coverage](COVERAGE.md)
- [Decision gaps](GAPS.md)

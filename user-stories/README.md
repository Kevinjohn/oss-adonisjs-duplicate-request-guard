# User story catalogue

Reviewed source: `323f0d64f2c5367b96297ce68843231881a1e7b1` (`main`, package v0.11.0). This full refresh reconciles the previous catalogue baseline `87c749f` and the targeted Account Kit follow-up at `5009c4b`. The nine stories cover public execution, installation, connection checking, receipt maintenance and completion diagnostics on SQLite and PostgreSQL. Story status describes availability. Test links identify supporting scenarios.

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

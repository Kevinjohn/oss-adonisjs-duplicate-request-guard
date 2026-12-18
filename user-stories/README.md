# User story catalogue

Reviewed [`main` at `0ad0d039a9f9afa03acef6d8baa601504671ae35`](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/commit/0ad0d039a9f9afa03acef6d8baa601504671ae35) (v0.11.1) against the [previous source review at `e556159c`](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/commit/e556159c7fbf29bec5254cb5f3ae58deb465e7b1). All nine stories carry forward across SQLite and PostgreSQL. The review covers connection monitoring during [transaction recovery](US-GUARD-06-recover-transaction.md) and [retention cutoffs beyond year 9999](US-GUARD-05-prune-receipts.md). [Installing receipt storage](US-GUARD-04-operate-receipts.md) covers recovery when publication finishes but the configure lock remains. The [Account Kit fixture](../tests/fixtures/account-kit/package.json) still exercises v0.17.3.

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

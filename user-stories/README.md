# User story catalogue

Reviewed [`main` at `766a26e6f60f8a29260e295530552edb43d7fcbd`](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/commit/766a26e6f60f8a29260e295530552edb43d7fcbd) (v0.11.5) against the [previous source review at `0ad0d039a9f9afa03acef6d8baa601504671ae35`](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/commit/0ad0d039a9f9afa03acef6d8baa601504671ae35) (v0.11.1). All nine stories carry forward across SQLite and PostgreSQL. This refresh reconciles the release and installed-consumer tooling changes; those checks remain contributor evidence, not additional package API stories. The review retains connection monitoring during [transaction recovery](US-GUARD-06-recover-transaction.md), [retention cutoffs beyond year 9999](US-GUARD-05-prune-receipts.md), configure-lock recovery in [receipt installation](US-GUARD-04-operate-receipts.md), and the [Account Kit fixture](../tests/fixtures/account-kit/package.json) at v0.17.3.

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

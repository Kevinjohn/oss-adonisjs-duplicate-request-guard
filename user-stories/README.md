# User story catalogue

Source baseline: `87c749f` (0.9.0). The catalogue covers seven public actions across execution, installation and maintenance. Story status describes availability, not a test result. Tests and examples support source reconciliation; links to them do not claim a test run.

Targeted follow-up: US-GUARD-02's optional Account Kit integration coverage was reconciled to source revision `5009c4b`. This does not refresh the other stories. Candidate archive results are runtime evidence for that archive, not evidence for a released Kit version.

## Index

| Story                                                 | Action                                             | Status   |
| ----------------------------------------------------- | -------------------------------------------------- | -------- |
| [US-GUARD-01](US-GUARD-01-execute-command.md)         | Run a deduplicated operation once                  | Current  |
| [US-GUARD-02](US-GUARD-02-compose-transaction.md)     | Deduplicate an operation inside a host transaction | Current  |
| [US-GUARD-03](US-GUARD-03-authorize-replay.md)        | Reauthorise access before replaying a result       | Current  |
| [US-GUARD-04](US-GUARD-04-operate-receipts.md)        | Install receipt storage                            | Operator |
| [US-GUARD-05](US-GUARD-05-prune-receipts.md)          | Remove completed receipts past the retry horizon   | Operator |
| [US-GUARD-06](US-GUARD-06-recover-transaction.md)     | Recover after the transaction ends unexpectedly    | Current  |
| [US-GUARD-07](US-GUARD-07-recover-pending-receipt.md) | Recover an orphaned pending receipt                | Operator |

## Files

- [Template and maintenance rules](TEMPLATE.md)
- [Roles, interfaces and source map](REFERENCE.md)
- [Capability coverage](COVERAGE.md)
- [Decision gaps](GAPS.md)

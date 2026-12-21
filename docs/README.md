# Request Deduplication

Transactional request deduplication for AdonisJS 7 and Lucid 22. Version 0.11.2 supports SQLite
with `better-sqlite3` and PostgreSQL 16 with `pg`.

## Start here

- [Getting started](guide/getting-started.md): install the release and publish the receipt migration.
- [Transactions and retries](guide/transactions.md): choose `execute` or `executeIn` and handle retries.
- [Prune expired receipts](recipes/prune-receipts.md): schedule retention without interrupting supported retries.
- [Receipt lifecycle](reference/): schema, replay rules, limits and maintenance.
- [Operation contract](reference/operation-contract.md): callbacks, authorization and exact replay policy.
- [Error reference](reference/errors.md): package error codes and their failure conditions.
- [API overview](reference/api-overview.md): TypeScript source and local API generation.

## Project files

- [README](../README.md)
- [User story catalogue](../user-stories/README.md)
- [Changelog](../CHANGELOG.md)
- [Security policy](../.github/SECURITY.md)
- [Contributing](../.github/CONTRIBUTING.md)

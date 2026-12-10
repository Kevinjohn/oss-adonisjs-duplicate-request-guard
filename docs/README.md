# Request Deduplication

Transactional request deduplication for AdonisJS 7 and Lucid 22 on SQLite and PostgreSQL. The
current release supports SQLite; PostgreSQL support is part of the unreleased candidate. This guide covers
installation, operation callbacks, receipt transactions, replay visibility, maintenance and errors.

## Start here

- [Getting started](guide/getting-started.md): install the release and publish the receipt migration.
- [Transactions and retries](guide/transactions.md): choose `execute` or `executeIn` and handle retries.
- [Receipt lifecycle](reference/): schema, replay rules, limits and maintenance.
- [Operation contract](reference/operation-contract.md): callbacks, authorization and exact replay policy.
- [Error reference](reference/errors.md): package error codes and their failure conditions.
- [API overview](reference/api-overview.md): TypeScript source and local API generation.

## Project files

- [README](../README.md)
- [Changelog](../CHANGELOG.md)
- [Security policy](../SECURITY.md)
- [Contributing](../CONTRIBUTING.md)

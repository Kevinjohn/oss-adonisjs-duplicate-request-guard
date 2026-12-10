# Decisions

## Receipt schema verification

SQLite takes the single-writer lock before inspecting indexes and reuses a schema cookie only
after a managed operation commits. PostgreSQL resolves the permanent receipt table on the active
search path and checks its indexes inside each transaction. This lets pooled transactions share
the table lock and avoids caching metadata across DDL changes or rollbacks.

## Departures

1. PKG-4. The npm package name `@kevinjohn/adonisjs-request-deduplication` intentionally differs from the repository name `oss-adonisjs-duplicate-request-guard`. The package was renamed to `@kevinjohn/adonisjs-request-deduplication` while keeping the existing GitHub repository slug intact so release archive URLs, documentation links, and clone remotes do not break.

# US-GUARD-04 — Install receipt storage

As an application operator, I want to configure the receipt table and a supported SQLite or PostgreSQL connection so that deduplicated operations can reserve and complete durable identities.

**Status:** Operator
**Access:** Host operator with migration and connection configuration access.
**Entry:** `node ace configure @kevinjohn/adonisjs-request-deduplication`, followed by `node ace migration:run`.
**Documentation:** [Install and connection contracts](../README.md#install).
**Source:** [configure](../configure.ts), [connection validation](../src/receipts.ts).
**Coverage:** [Configure tests](../tests/configure.spec.ts), [connection tests](../tests/connections.spec.ts).

## Acceptance criteria

- Configure publishes the receipts migration once. It looks in the migrations directory and every subdirectory below it. An existing regular script file that Lucid's recursive migration inventory lists (`.ts` other than `.d.ts`, `.js`, `.mjs` or `.cjs`) and whose name without its extension ends `_create_request_receipts_table` counts as installed and is left unchanged, whatever its extension.
- Any entry ending `_create_request_receipts_table.ts` that is not a regular file stops configure with an error naming it, before anything is published: a directory, a broken link, and also a symbolic link that resolves to a regular migration file, which Lucid's inventory does not list. Replace it with a regular migration file or remove it, then rerun.
- An installed file does not prove storage exists: include the publication directory in Lucid's configured migration paths or move the file there, then apply the migration; its down migration drops the receipts table and its replay history.
- A missing migrations directory counts as no existing migration and the migration is published. Any other read failure of the migrations directory (for example permissions, or a file in its place) stops configure with that error before anything is published; fix the directory and rerun.
- Configure takes an exclusive publication claim at `.request-receipts-configure.lock` in the application root before checking for an existing migration. A simultaneous run fails with a rerun diagnostic; once publication finishes, a rerun preserves the migration. Configure attempts to release the claim even when publication fails; claim removal can fail and leave it behind. The operator may remove a stale empty lock directory only after confirming no configure is still running.
- The migration creates `request_receipts` with state/result consistency checks and unique operation/command-ID and operation/request-key indexes. SQLite indexes use BINARY collation. PostgreSQL requires a logged table, deterministic text/varchar columns with sufficient capacity, and full unique indexes using standard btree equality with each column's deterministic collation. The supplied migration uses the `C` collation. PostgreSQL also rejects deferrable arbiter indexes. Execution verifies storage before calling the operation. It can reuse SQLite verification for the same schema version on the same connection after a successful managed commit. Missing or incompatible storage raises `E_RECEIPT_SCHEMA`. An outdated cross-actor unique index can also raise this error if reservation hits it.
- Public operations support better-sqlite3 and PostgreSQL. SQLite requires pool maximum one (the default). A competing open Lucid connection is refused when another still-open connection to the same resolved database file was registered by an operation or `assertSupportedConnection`; write-pool destruction removes registered owners, and registration treats a cleared or replaced pool as available. A late destruction event for an old pool does not clear a newer claim. Unregistered external writers, hard-linked paths and `file:` URI filenames are not detected. Each in-memory or blank-filename connection is independent. A file not created yet is identified through its directory's real path; any other failure to resolve the database path (for example a link loop, or a file used as a directory) surfaces as that filesystem error and the path is not registered.
- The package provides APIs and a migration hook, without mounting HTTP routes or a scheduled cleanup job.

- PostgreSQL uses regular connection pooling and checks the qualified permanent receipt table and its unique indexes. Pause guarded traffic and maintenance and drain open transactions before changing the receipt table, its inheritance or partitions, or its schema resolution. For older `varchar(255)` migrations, convert `scope_id`, `command_id`, `operation` and `request_key` to `text COLLATE pg_catalog."C"` before raising the package identity limit or using longer values; see the [upgrade SQL](../docs/guide/getting-started.md#install-and-configure).

## User flow

```mermaid
flowchart TD
    A["Operator configures a supported database connection"] --> B["Run configure"]
    B --> L["Claim publication"]
    L -->|Already claimed| Z["Wait for active configure, then rerun"]
    Z --> B
    L -->|Claim acquired| R{"Migrations directory readable?"}
    R -->|Missing or readable| C{"Migration already published?"}
    R -->|Unreadable| X["Configure fails; fix directory and rerun"]
    X --> B
    C -->|Matching entry is not a file| Y["Configure fails naming the entry; nothing published; fix entry and rerun"]
    Y --> B
    C -->|Yes| D["Existing file remains unchanged"]
    C -->|No| E["Publish receipt migration"]
    E -->|Publication fails| P["Claim removal attempted; correct error and rerun"]
    P --> B
    D --> M["Host runs Lucid migrations"]
    E --> M
    M --> F["Host invokes deduplicated operations"]
    F --> G{"Supported connection?"}
    G -->|No| H["Receive dialect or pool/connection error"]
    G -->|Yes| J{"Both required receipt indexes valid?"}
    J -->|No| K["Operation reports schema error; correct the table or indexes"]
    J -->|Yes| I["Operations use receipt identities"]
```

## Code flow

Scope: configure publication and connection validation; application migration execution is owned by Lucid.

```mermaid
flowchart TD
    A["configure(command)"] --> L["Acquire exclusive claim at the application root"]
    L -->|Filesystem error| X["Rethrow before createCodemods"]
    L -->|Claim path already exists| Z["Throw publication claim error with rerun guidance"]
    L -->|Acquired| R{"Migrations directory exists?"}
    R -->|No| E
    R -->|Yes| N{"Recursive readdir: an entry ending _create_request_receipts_table.ts that is not a regular file?"}
    N -->|Yes, including a symlink| Y["Throw naming the entry before createCodemods; attempt claim removal"]
    N -->|No| C{"Lucid sourceFiles inventory, recursive: a script file named *_create_request_receipts_table?"}
    C -->|Yes| D["Log skip and return from configure"]
    D --> T["Release publication claim"]
    C -->|No| E["codemods.makeUsingStub creates directories as needed and publishes migration"]
    E -->|Success| T
    E -->|Throws| P["Attempt claim removal and preserve the original error"]
    N -->|Directory inspection fails| P
    C -->|Directory inspection fails| P
    T -->|Claim removal fails| W["Propagate filesystem error"]
    T -->|Claim removed| F["Host runs Lucid migration; existing file does not prove application"]
    G["execute, executeIn, pruneReceipts, recoverPendingReceipt or explicit host boot check"] --> H["assertSupportedConnection"]
    H --> I["Validate dialect and pool; start ConnectionWatcher.watch; for files call WriterTracker.register"]
    I -->|Valid| J["Continue to the requested API"]
    J -->|Execution or receipt maintenance| V["Verify the receipt schema under the SQLite writer lock or PostgreSQL table lock"]
    V -->|Invalid| S["Throw E_RECEIPT_SCHEMA"]
    V -->|Valid| U["Continue along execution or maintenance path"]
    I -->|Invalid| Q["RuntimeException"]
    I -->|Database path cannot be inspected| Q2["Filesystem error surfaces unchanged; nothing registered"]
```

**Code references:** [Configure hook](../configure.ts), [migration](../stubs/make/migration/create_request_receipts_table.stub), [connection check](../src/receipts.ts), [SQLite receipt index verification](../src/receipt_schema.ts), [PostgreSQL receipt index verification](../src/postgres_receipt_schema.ts), [writer tracker](../src/writer_tracker.ts).

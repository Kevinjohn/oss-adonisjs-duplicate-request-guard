# US-GUARD-04 — Install receipt storage

As an application operator, I want to install the package and configure receipt storage on a supported SQLite or PostgreSQL connection so that deduplicated operations can reserve and complete durable identities.

**Status:** Operator
**Access:** Host operator with migration and connection configuration access.
**Entry:** Run `pnpm add <release archive>` using the [installation guide](../docs/guide/getting-started.md#install-and-configure), then `node ace configure @kevinjohn/adonisjs-request-deduplication` and `node ace migration:run`.
**Documentation:** [Install and connection contracts](../README.md#install), [installation guide](../docs/guide/getting-started.md#install-and-configure).
**Source:** [configure](../configure.ts), [connection validation](../src/receipts.ts).
**Coverage:** [Configure tests](../tests/configure.spec.ts), [connection tests](../tests/connections.spec.ts).

## Acceptance criteria

- Install the archive from GitHub Releases with Node.js 24.11.1+, AdonisJS 7, Lucid 22 and `@adonisjs/assembler ^8.0.0` as a host dev dependency. Use `better-sqlite3` with `pool.max: 1`, or `pg` with PostgreSQL 16, standard pooling and `READ COMMITTED`.
- Configure publishes the receipts migration once. It looks in the migrations directory and every subdirectory below it. An existing regular script file that Lucid's recursive migration inventory lists (`.ts` other than `.d.ts`, `.js`, `.mjs` or `.cjs`) and whose name without its extension ends `_create_request_receipts_table` counts as installed and is left unchanged.
- Any entry ending `_create_request_receipts_table.ts` that is not a regular file stops configure with an error naming it, before anything is published: a directory, a broken link, and also a symbolic link that resolves to a regular migration file, which Lucid's inventory does not list. Replace it with a regular migration file or remove it, then rerun.
- An installed file does not prove storage exists: include the publication directory in Lucid's configured migration paths or move the file there, then apply the migration; its down migration drops the receipts table and its replay history.
- A missing migrations directory counts as no existing migration and the migration is published. Any other read failure of the migrations directory (for example permissions, or a file in its place) stops configure with that error before anything is published; fix the directory and rerun.
- Configure takes an exclusive publication claim at `.request-receipts-configure.lock` in the application root before checking for an existing migration. A simultaneous run fails with a rerun diagnostic; once publication finishes, a rerun preserves the migration. If claim removal fails after publication or a skip, configure reports the removal error. If publication also failed, its original error takes precedence. The operator may remove a stale empty lock directory only after confirming no configure is still running.
- The migration creates `request_receipts` with state/result consistency checks and unique operation/command-ID and operation/request-key indexes. SQLite verifies the `id` column and the required BINARY indexes. It can reuse verification for the same schema version on the same connection after a successful managed commit. PostgreSQL verifies the first permanent receipt table on the search path and its full unique indexes. See the [schema contract](../docs/reference/README.md#schema-and-transactions) for PostgreSQL column, collation, inheritance and index requirements. A failed schema check raises `E_RECEIPT_SCHEMA`. Other faults, such as a missing SQLite `updated_at` column, can propagate as database errors.
- SQLite connection pool and writer ownership, database-path resolution limits, and detection startup are covered by [the boot and reopened-connection check](US-GUARD-08-check-connection.md).
- Pause guarded traffic and maintenance and drain open transactions before changing PostgreSQL receipt storage or its search-path resolution. On older PostgreSQL `varchar(255)` schemas, the default `maxIdentityBytes` of 1,024 requires the [column upgrade](../docs/guide/getting-started.md#install-and-configure) even when the current request uses short values.

## User flow

```mermaid
flowchart TD
    A["Install the release archive and configure a supported database connection"] --> B["Run configure"]
    B --> L["Claim publication"]
    L -->|Already claimed| Z["Wait for configure to finish. Remove an empty stale lock only after confirming no run is active"]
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
    D --> T{"Claim released?"}
    E -->|Published| T
    T -->|No| Z
    T -->|Yes| M["Host runs Lucid migrations"]
    M --> F["Host invokes deduplicated operations"]
    F --> G{"Supported connection?"}
    G -->|No| H["Receive dialect or pool/connection error"]
    G -->|Yes| J{"Receipt table and both identity indexes valid?"}
    J -->|No| K["Operation reports a schema or database error; correct the receipt table"]
    J -->|Yes| I["Operations use receipt identities"]
```

## Code flow

Scope: configure publication and connection validation; application migration execution is owned by Lucid.

```mermaid
flowchart TD
    A["configure(command)"] --> L["Acquire exclusive claim at the application root"]
    L -->|Filesystem error| X["Rethrow before createCodemods"]
    L -->|Claim path already exists| Z["Throw publication claim error with rerun guidance"]
    L -->|Acquired| R{"Recursive readdir finds entries?"}
    R -->|Missing or empty| E
    R -->|Read fails| P
    R -->|Yes| N{"An entry ending _create_request_receipts_table.ts that is not a regular file?"}
    N -->|Yes, including a symlink| Y["Throw naming the entry before createCodemods; attempt claim removal"]
    N -->|No| C{"Lucid sourceFiles inventory, recursive: a script file named *_create_request_receipts_table?"}
    C -->|Yes| D["Log skip and finish publication without writing"]
    D --> T["Release publication claim"]
    C -->|No| E["codemods.makeUsingStub creates directories as needed and publishes migration"]
    E -->|Success| T
    E -->|Throws| P["Attempt claim removal and preserve the original error"]
    C -->|Directory inspection fails| P
    T -->|Claim removal fails| W["Propagate filesystem error"]
    T -->|Claim removed| F["Host runs Lucid migration; existing file does not prove application"]
    G["execute, executeIn, pruneReceipts or recoverPendingReceipt starts"] --> H["assertSupportedConnection"]
    H --> I["Validate supported dialect and required SQLite pool; start connection observation"]
    I -->|Valid| J["Continue to the requested API"]
    J -->|Execution or receipt maintenance| V["Resolve and verify receipt storage under the SQLite writer lock or PostgreSQL table lock"]
    V -->|Invalid| S["Throw E_RECEIPT_SCHEMA"]
    V -->|Valid| U["Continue along execution or maintenance path"]
    I -->|Invalid| Q["RuntimeException"]
    I -->|Database path cannot be inspected| Q2["Filesystem error surfaces unchanged; nothing registered"]
```

**Code references:** [Configure hook](../configure.ts), [migration](../stubs/make/migration/create_request_receipts_table.stub), [connection check](../src/receipts.ts), [SQLite receipt index verification](../src/receipt_schema.ts), [PostgreSQL receipt index verification](../src/postgres_receipt_schema.ts), [writer tracker](../src/writer_tracker.ts).

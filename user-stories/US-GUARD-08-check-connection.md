# US-GUARD-08 — Check a connection before guarded work

As a host application maintainer, I want to check each Lucid connection at startup and after reconnecting so that unsupported configuration fails early and transaction observation starts before guarded work.

**Status:** Operator
**Access:** Host code with access to the configured Lucid client.
**Entry:** Call `requestDeduplicator.assertSupportedConnection(client)` in a preload and again when a connection is reopened.
**Documentation:** [Establish connection support at boot](../docs/guide/transactions.md#establish-connection-support-at-boot).
**Source:** [`assertSupportedConnection`](../src/receipts.ts) and [`ConnectionWatcher.watch`](../src/connection_watcher.ts).
**Coverage:** [Connection registration](../tests/connections.spec.ts), [dialect and pool checks](../tests/sqlite_pool.spec.ts), [transaction loss](../tests/lost_transaction.spec.ts).

## Acceptance criteria

- `client` is required. Pass a Lucid query client such as `db.connection()` or a transaction client. The call is synchronous and returns no value. Use it before host statements whose transaction lifecycle should be observed. Without an explicit check, the first deduplicated execution starts observation. It cannot observe events that already happened.
- PostgreSQL accepts a `pg` connection with standard pooling. The check installs the PostgreSQL watcher. The host must configure `READ COMMITTED`. The operation checks its transaction identity and receipt schema when it runs.
- SQLite requires `better-sqlite3` and `pool.max: 1` (an omitted maximum is treated as one). An unsupported dialect or pool maximum throws `RuntimeException`. Blank filenames and `:memory:` databases are independent. For a database file, the check registers the Lucid write pool against the resolved path and throws if a different open Lucid writer already owns it or no write pool exists.
- Paths that resolve to the same file share a registration, including symlinks. When the file is absent, resolution uses the real parent directory. Other filesystem errors propagate. The registry tracks Lucid writers that have been registered in this process. External writers and aliases such as hard links are outside that check.
- Closing the write pool releases its registration. A cleared or replaced pool also makes the registration available on the next check. A delayed close event for an earlier pool leaves a newer registration intact.
- The call checks connection support and starts observation. To install or validate receipt storage, follow [US-GUARD-04](US-GUARD-04-operate-receipts.md). If a later operation reports a lost transaction, follow [US-GUARD-06](US-GUARD-06-recover-transaction.md).

## User flow

```mermaid
flowchart TD
    A["Start the host or reopen a connection"] --> B["Check the configured connection before guarded work"]
    B --> C{"Check succeeds?"}
    C -->|No| D["Inspect the configuration or path error and correct it"]
    D --> B
    C -->|Yes| E["Proceed with observation active for subsequent statements"]
```

## Code flow

```mermaid
flowchart TD
    A["assertSupportedConnection(client)"] --> B{"Client dialect and pool?"}
    B -->|PostgreSQL| C["ConnectionWatcher.watch delegates to PostgresConnectionWatcher.watch"]
    B -->|Unsupported dialect or SQLite pool| D["Throw RuntimeException"]
    B -->|better-sqlite3 with pool max one| E["ConnectionWatcher.watch installs SQLite listeners"]
    E --> F{"Trimmed filename identifies a file?"}
    F -->|Blank or memory| J["Return with connection observation active"]
    F -->|File| G["resolveDatabasePath resolves file or real parent directory"]
    G -->|Filesystem error| H["Propagate error without registering path"]
    G -->|Resolved| I["WriterTracker.register checks or claims the current write pool"]
    I -->|Another registered writer or no pool on a new claim| D
    I -->|Claim accepted| J
    C --> J
    I -.->|Registered write pool later closes| K["poolDestroySuccess removes its claim if still current"]
```

**Code references:** [Connection check and path resolution](../src/receipts.ts), [connection watcher](../src/connection_watcher.ts), [PostgreSQL watcher](../src/postgres_connection_watcher.ts), [SQLite writer tracker](../src/writer_tracker.ts).

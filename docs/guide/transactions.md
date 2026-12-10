# Transactions and retries

The guard stores the receipt in the same SQLite or PostgreSQL transaction as the application write.
A completed receipt and its work therefore commit or roll back together when using `execute`. For ordinary
operation failures, the guard attempts to roll back its savepoint before surfacing the error. Cleanup
can fail, and the transaction may already be lost, so do not assume every rejected call leaves the
outer transaction usable. See the [receipt lifecycle transaction notes](../reference/#schema-and-transactions)
for savepoint cleanup and lost-transaction boundaries.

## Let the guard own the transaction

Call `execute(connection, operation, input, limits?)` when no outer transaction must include the
operation. On SQLite, the guard takes the writer lock and verifies the receipt schema before
opening its savepoint. On PostgreSQL, it opens the savepoint first, then locks and verifies
the qualified receipt table. Both run callbacks sequentially. `execute` accepts a connection
client and rejects a transaction client.

## Use a caller transaction

Use `executeIn(trx, operation, input, limits?)` when the receipt and operation belong in an existing
transaction. Await the operation before issuing another query on that transaction:

```ts
await db.transaction(async (trx) => {
  const outcome = await requestDeduplicator.executeIn(trx, createNote, input)
  if (!outcome.replayed) {
    await trx.from('audit_events').insert({ note_id: outcome.result.noteId })
  }
})
```

`executeIn` uses a savepoint, but its result is provisional. The host transaction still decides
whether the receipt and surrounding writes commit. The guard does not deduplicate arbitrary writes
made by the caller. The example uses `outcome.replayed` to skip the audit insert when returning a
stored result. If the operation rejects, decide whether to continue with a still-usable transaction
or roll it back. Stop querying after the transaction ends.

## Keep callbacks retry-safe

The host may retry its transaction, so `authorizeAccess`, `authorizeReplay`, `authorizeExecute` and
`work` may run again. Keep them database-only, use the supplied `trx`, and avoid sending email or
webhooks directly. Write an outbox record inside `trx` and deliver it from a separate process.

The package snapshots payload JSON synchronously when execution starts. The hash and callbacks use
that frozen copy, even if the caller later mutates its original object. Each operation opens a
savepoint. Await nested `executeIn` calls inside their parent callback; concurrent sibling operations
on the same transaction fail fast with `E_CONCURRENT_OPERATION` or
`E_UNAWAITED_NESTED_OPERATION`.

## Establish connection support at boot

Call `requestDeduplicator.assertSupportedConnection(db.connection())` in a preload for each
connection, and again after reopening one. The method verifies `better-sqlite3` and `pool.max: 1`
for SQLite; PostgreSQL uses ordinary pooling. Transaction loss checks observe the connection after
the call. For a transaction client, call the check before host queries that may end or replace its
transaction so those events are observed before the first `executeIn`.

The [API overview](../reference/api-overview.md) links to the method contracts and transaction boundaries.

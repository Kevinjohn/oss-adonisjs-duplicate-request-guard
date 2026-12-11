# Prune expired receipts

Run `pruneReceipts` from a scheduled job after the application's retry window has expired. Once a
receipt is deleted, the same request identity can execute again. Base the cutoff on the longest
time a client or job may retry, including delayed or manual retries that the application supports.

For an application whose retry window has safely expired by seven days, use the same seven-day
retention on each scheduled run:

```ts
import db from '@adonisjs/lucid/services/db'
import { requestDeduplicator } from '@kevinjohn/adonisjs-request-deduplication'

const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
const deleted = await requestDeduplicator.pruneReceipts(db.connection(), {
  olderThan: sevenDaysAgo,
})
```

The job uses a standalone Lucid connection. It returns the number of completed receipts deleted
whose last update was strictly before the cutoff. A failed later batch leaves earlier deletions
committed. After investigating the failure, rerun with the same cutoff to finish that window.

Pruning leaves pending receipts in place. See [retention and recovery](../reference/#retention-and-recovery)
for the database-specific batch behavior and how to investigate a pending receipt.

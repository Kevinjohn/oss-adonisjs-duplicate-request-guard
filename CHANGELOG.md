# Changelog

## 0.12.1 - 2027-01-02

### Changed

- Build and test with patched `minimatch` and `glob` releases. Applications never install them
  through this package, and its published code is unchanged.

## 0.12.0 - 2027-01-01

### Changed

- **Breaking:** `E_DUPLICATE_REQUEST_CONFLICT`, `E_DUPLICATE_REQUEST_IN_PROGRESS`, `E_RECEIPT_RETRY`
  and `E_INVALID_COMMAND_VALUE` answer `{ errors: [{ code, message }] }` with
  `Cache-Control: no-store`. They no longer use the application's content negotiation and status
  pages. The message is translated under `errors.<code>` when `ctx.i18n` exists. Catch the exception
  in your HTTP exception handler to render a page.
- `E_DUPLICATE_REQUEST_IN_PROGRESS` reads "A matching command is still pending", and the refusal of
  U+0000 in a `commandId` or `requestKey` no longer names the database.
- **Breaking:** the `E_RECEIPT_RETRY` constructor takes a message and a `cause`, and no longer a
  `code` or `status`.

## 0.11.6 - 2026-12-31

### Changed

- Clarify how to verify request receipts and replay behavior in a consuming application.

## 0.11.5 - 2026-12-27

- Move the guides and generated API reference to Astro Starlight. The documentation build checks
  local links, assets and heading anchors in the downloadable site. The published code
  is unchanged.

## 0.11.4 - 2026-12-26

- Extend the tests for replay and conflict outcomes under SQLite and PostgreSQL contention. The published code is unchanged.

## 0.11.3 - 2026-12-24

- Require Node.js 24.11.1 or later.
- State the exact Node.js floor in the contributor and API guides.

## 0.11.2 - 2026-12-17

- Refresh receipt maintenance and recovery guidance. Improve declaration builds and internal boundaries, add PostgreSQL coverage for extended-year cutoffs, and align the development toolchain and suite verification.

## 0.11.1 - 2026-12-11

### Added

- Publish the guides, receipt-pruning recipe and generated TypeScript API on GitHub Pages; add
  TSDoc for the package root and public API.

### Changed

- Clarify SQLite receipt-pruning batch behavior and format the public callback type conditional.

## 0.11.0 - 2026-12-10

### Added

- Add a local documentation site with generated TypeScript API pages and source Markdown link checks.
- Support PostgreSQL 16 through Lucid's `pg` client, including pooled duplicate arbitration,
  catalog-based schema verification, and receipt pruning and recovery. The one-connection
  pool and file-based writer tracking apply to SQLite.

## 0.10.1 - 2026-12-07

### Changed

- Declare optional TypeScript peer support for `^5.9.3 || ^6.0.3` and lower the optional Assembler peer floor to `^8.0.0` for configure tooling.

## 0.10.0 - 2026-12-06

### Breaking changes

- A host-supplied `actorId`, `scopeId` or operation name that is not a string or exceeds
  `maxIdentityBytes`, alone or in the encoded operation/actor tuple, now throws
  `InvalidArgumentsException` (500) instead of `E_INVALID_COMMAND_VALUE` (400). Client
  `commandId`, `requestKey` and payload errors are unchanged.

### Changed

- Refusals from `execute`, `pruneReceipts` and `recoverPendingReceipt` inside a transaction
  mention Lucid's global test transaction.
- `pruneReceipts` deletes in batches of up to 1,000 receipts, each in its own transaction, and
  yields between batches so other writers are not locked out. A failure part-way leaves earlier
  batches deleted; rerun it.

### Fixed

- Nested Lucid transaction clients (`trx.transaction()`) now share their parent's operation stack,
  so an unawaited or concurrent `executeIn` on one fails with `E_UNAWAITED_NESTED_OPERATION` or
  `E_CONCURRENT_OPERATION` instead of committing work without a receipt.

## 0.9.0 - 2026-12-02

- Add `requestDeduplicator.recoverPendingReceipt` to remove one confirmed orphaned pending
  receipt by its stored row UUID. Pause traffic and jobs for the affected operation, wait for
  in-flight attempts to finish, and reconcile committed writes and external effects before
  confirming that re-execution is safe.
- Recovery uses a standalone connection and takes the SQLite writer lock in its own
  transaction. It leaves completed and unrelated receipts intact. Default pruning still
  applies only to completed receipts.

## 0.8.0 - 2026-12-02

- Refresh the user-story catalogue against the current implementation.

## 0.7.0 - 2026-12-01

### Breaking changes

- Every operation must define `authorizeReplay` or attest with
  `replayVisibility: 'covered-by-access'`. Add the attestation where `authorizeAccess` covers the
  entire result, or add a callback to check narrower visibility. Existing callbacks that return
  nothing to allow or throw to deny continue to work. A callback can now return
  `{ action: 'redact', result: replacement }` for one replay. Redactions leave stored receipts
  intact. [Replay visibility and migration](README.md#replay-visibility).

## 0.6.0 - 2026-11-30

### Security

- Verify both full binary-collated unique receipt indexes before calling host authorisation or
  work, and recheck when SQLite reports a schema change. Verify custom receipt schemas before
  upgrading.
- Hash and pass the same frozen JSON payload snapshot to operation callbacks.
- Enforce host-configurable UTF-8 size limits for receipt identity, payload and result data.
  Defaults are 1,024 bytes per identity field and 65,536 bytes each for payloads and results.
  Operations with existing larger values need explicit limits. Oversized fresh results roll back
  the operation and existing oversized results are refused on replay.
- Return a fixed completion error message. Opt-in diagnostics report only whether completion
  matched zero or multiple pending receipts. Code that constructs `E_RECEIPT_NOT_PENDING`
  directly now calls the constructor without arguments. The error code and class are unchanged.

## 0.5.0 - 2026-11-30

### Fixed

- Cap canonical JSON serialization recursion depth at 32 levels so deeply nested payloads and
  results throw `E_INVALID_COMMAND_VALUE` / `E_INVALID_COMMAND_RESULT` instead of overflowing the
  call stack.
- Guard `WriterRegistry.#release` against missing file entries on redundant disconnect events.

### Changed

- Verify transaction composition with the published Account Kit 0.12.0 archive.
- Align the isolated release consumer fixture (`tests/fixtures/release_consumer`) with
  `@adonisjs/tsconfig/tsconfig.app.json`.
- Clarify `E_DUPLICATE_REQUEST_IN_PROGRESS` wording in `README.md` to match the implementation.
- Add standard README badges, pre-release notice, and community health files (`SECURITY.md`,
  `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue templates, PR template, and `FUNDING.yml`).

## 0.4.0 - 2026-11-29

### Breaking changes

- The package is now `@kevinjohn/adonisjs-request-deduplication`. Remove
  `@kevinjohn/adonisjs-duplicate-request-guard`, install the new release archive, and update
  root and `/types` imports and any Ace configure commands to use the new package name.
- Import `requestDeduplicator` and call its `execute`, `executeIn`, `pruneReceipts` and
  `assertSupportedConnection` methods. Replace the four previous named function imports.
- Replace `ExecuteInput.command` with `ExecuteInput.requestIdentity` in calls to `execute` and
  `executeIn`. Replace imports of `CommandIdentity` with `RequestIdentity`. Keep sending the
  same `commandId` and `requestKey` values on retries. Existing migrations and stored receipts
  continue to work without a database change.
- Replace catches for `E_TRANSACTION_OWNER` with `InvalidArgumentsException` and catches for
  `E_UNSAFE_SQLITE_POOL` or `E_UNSUPPORTED_DIALECT` with `RuntimeException`, imported from
  `@adonisjs/core/exceptions`. The three old exports and their named exception classes have
  been removed.
- Rename `E_CONCURRENT_COMMAND` / `ConcurrentCommandException` to `E_CONCURRENT_OPERATION` /
  `ConcurrentOperationException`, and `E_UNAWAITED_NESTED_COMMAND` /
  `UnawaitedNestedCommandException` to `E_UNAWAITED_NESTED_OPERATION` /
  `UnawaitedNestedOperationException`. Their messages say "operation" in place of "command".

### Changed

- Verify transaction composition with the published Account Kit 0.11.0 archive.

- Move the release consumer smoke fixture from `examples/release-consumer` to
  `tests/fixtures/release_consumer` and retire the `PKG-29` convention departure.
- Configure publishes the migration through the framework codemod. It takes its publication
  lock at the application root and reports the full path if a lock is already held.
  Finish any configure run using the old release before upgrading.
- Assembler ^8.6.0 is declared as an optional peer for configure tooling.
- Releases reuse the successful `checks.yml` push or manual run for the exact commit on `main` before
  building and validating the release archive.

## 0.3.1 - 2026-11-25

- Exercise transaction composition against the published Account Kit `0.8.0` archive.

## 0.3.0 - 2026-11-24

- Exercise the transaction bridge with Account Kit 0.7.0.
- Throw guard exceptions through their existing `E_*` exports and use the classes' static
  codes, statuses and fixed messages. Existing exception exports remain available.
- Add TypeScript examples for `assertSupportedConnection`, `executeIn`, `execute` and
  `pruneReceipts`.

## 0.2.3 - 2026-11-24

- Clarify operation identity, nested execution in the same transaction and rollback when a work result fails validation.
- Exercise the transaction bridge with Account Kit 0.6.1.

## 0.2.2 - 2026-11-23

- Test against Account Kit 0.5.2.
- Changed: correction to 0.2.0, whose entry omitted two behaviour changes. Configure takes an
  exclusive publication claim, a temporary `.request-receipts-configure.lock` directory in the
  migrations directory, so a simultaneous configure fails and must be rerun. A nested `executeIn`
  promise was observed by the package so that dropping it raised no unhandled rejection.
- Fixed: a dropped nested `executeIn` that failed and settled before its parent finished was
  swallowed since 0.2.0, and the parent could commit. Its rejection is unhandled again, as in
  0.1.3; a nested operation the parent reports as its failure's `cause` still raises none.
- Changed: the "already claimed" configure exception names the absolute lock directory path.
- Changed: a SQLite database path that cannot be inspected for any reason other than a file not
  created yet (for example a link loop, or a file used as a directory) now fails the connection
  check with that filesystem error instead of being registered under its directory's real path.

## 0.2.1 - 2026-11-22

- Test against Account Kit 0.5.1.
- Capture operation identity before managed transaction acquisition.
- Recognize nested receipts migrations and reject matching symlinks during configure.

## 0.2.0 - 2026-11-21

- Test against Account Kit 0.5.0.
- Document and verify the package user stories and implementation flows.

## 0.1.3 - 2026-11-21

- Test against Account Kit 0.4.2.

## 0.1.2 - 2026-11-20

- Document a transactional note insert and its replay using the API starter. Explain when to
  authorize replay separately, when to consume single-use authorization, and how to handle external
  effects such as email and webhooks.

## 0.1.1 - 2026-11-19

- Fixed: after SQLite ended a host transaction (`INSERT OR ROLLBACK`, a busy abort), a later
  `executeIn` on the same client could commit its receipt and writes. Commands on that client and
  its child transactions are now refused with the new `E_TRANSACTION_LOST` until the transaction
  is rolled back. See "Original errors" in the README for the two limits.
- Fixed: an error whose `cause` accessor throws could skip the rollback of a command with an open
  nested command.
- Fixed: a command id or request key that is not well-formed Unicode ran once and then conflicted
  with its own retry. It is now refused with `E_INVALID_COMMAND_VALUE` before any policy runs.
- Fixed: `pruneReceipts` with a cutoff beyond year 9999 deleted nothing; it now deletes every
  completed receipt.
- Fixed: payloads and results with getters, setters or non-enumerable keys passed validation and
  could replay a different value. They are refused like other non-plain data.
- Fixed: a SQLite filename with surrounding whitespace bypassed the single-writer check, and closed
  connections stayed in its registry.
- Fixed: an aborted nested command could start further nested commands, an open grandchild was not
  aborted, and the `cause` attached to the parent could differ from the error the child rejected
  with.
- Changed: `authorizeReplay` receives its own copy of the stored result, so a policy that edits it
  no longer changes what the caller gets. Redact after `execute` returns.
- Fixed: a callback that mutated the input's command identity, actor or scope during the call could
  make completion miss the reserved receipt. They are read once when the call starts.

- Verify the packed guard and transaction-loss handling against the supported consumer profiles.
  The Account Kit integration fixture uses 0.4.1.

## 0.1.0 - 2026-11-08

First release.

- `execute` (opens its own transaction) and `executeIn` (runs in your transaction). A request's
  receipt is reserved by a unique index and completed with the request's own writes; a repeat gets
  the stored result.
- A required `authorizeAccess` policy, and optional `authorizeReplay`, `parseAuthorization` and
  `authorizeExecute` policies. An omitted optional policy allows; a parser is required when the
  authorization type excludes `undefined`.
- Requests nest safely: one at a time per transaction (`E_CONCURRENT_COMMAND`), unawaited nested
  requests are rolled back (`E_UNAWAITED_NESTED_COMMAND`), and an aborted nested request stops at its
  next checkpoint.
- Plain-JSON payloads and results (`E_INVALID_COMMAND_VALUE`, `E_INVALID_COMMAND_RESULT`).
- better-sqlite3 only, with a single-connection pool check (`E_UNSAFE_SQLITE_POOL`) and the writer
  lock taken before the first read.
- `pruneReceipts`, typed exceptions, and `node ace configure` publishing the `request_receipts`
  migration.

# Operation contract

`Operation<Payload, Authorization, Result>` describes one named write with the callbacks used for
fresh execution and replay. TypeDoc shows the exported `Operation` alias and its actual
intersection/union. Its two underlying helper types remain private implementation names; this page
spells out the resulting public contract without adding those names to the package exports.

## Required fields

- `name`: stable host-chosen namespace for request keys. Receipts are scoped to this name and the
  host-derived actor ID.
- `authorizeAccess(context)`: runs after identity and receipt schema checks and after the savepoint
  opens. It checks access before reservation and on every replay. Throw to deny.
- `work(context, authorization)`: runs on a fresh reservation. It performs the write and returns a
  plain JSON result that is stored in the receipt.
- Exactly one replay policy, described below.

`OperationContext<Payload>` provides `actorId`, `scopeId`, a read-only canonical JSON `payload`
snapshot, and the active Lucid `trx`. Use `trx` for callback database work. Callbacks that run in the
transaction may run again if the host retries it, so they must be database-only and safe to rerun.

## Fresh-execution authorization

`parseAuthorization(raw)` is optional only when `Authorization` includes `undefined`; otherwise it is
required. It runs synchronously for fresh reservations only, receives the input's opaque optional
`authorization`, and returns the value passed to `authorizeExecute` and `work`. It has no transaction
context.

`authorizeExecute(context, authorization)` is optional and runs on a fresh reservation after
`parseAuthorization`. Omit it to allow the write after `authorizeAccess` succeeds. Neither callback
runs for a matching completed replay.

## Replay policy union

Choose one branch; supplying both, neither or an invalid policy raises `InvalidArgumentsException`
before operation callbacks run.

### Access covers the whole result

```ts
{
  replayVisibility: 'covered-by-access'
  authorizeReplay?: never
}
```

This attests that current `authorizeAccess` permits the actor to read every field in the stored
result.

### Check replay visibility separately

```ts
{
  authorizeReplay(
    context: OperationContext<Payload>,
    result: Result,
    requestIdentity: Readonly<RequestIdentity>
  ): Promise<void | ReplayRedaction<Result>> | void | ReplayRedaction<Result>
  replayVisibility?: never
}
```

The callback runs for each matching completed receipt and receives a copy of the validated stored
result plus the matched `commandId` and `requestKey`. Return `undefined` to allow that result, return
`{ action: 'redact', result: replacement }` to replace it for this response, or throw the host's
access exception to deny it. A replacement must match `Result` and the plain-JSON and byte limits.
It does not replace the stored receipt.

Before either policy runs, the guard validates the current access callback, checks the matching
receipt state, and confirms that the stored result is valid JSON within the configured result limit.

## Result and input rules

`ExecuteInput<Payload>` contains host-derived `actorId`, host-authorized `scopeId`, validated payload,
paired `RequestIdentity`, and optional opaque `authorization`. The client must preserve both
identity values on retry. The hash covers `scopeId` and the canonical JSON payload. A changed scope
or payload with a reused identity conflicts.

`work` must return plain JSON data. Non-JSON results and redactions raise
`E_INVALID_COMMAND_RESULT`. JSON replay canonicalizes negative zero as `0`. `ReceiptLimits` can set
positive safe integer byte limits for identity, payload and result data; keep those values stable
across retries.

See the [operation type declarations](../../src/types.ts) and [API overview](api-overview.md) for the
exported types. The [receipt lifecycle](./) covers callback ordering, transaction behavior and
stored-result rules.

# API overview

Browse the [generated TypeScript API](https://kevinjohn.github.io/oss-adonisjs-duplicate-request-guard/reference/api/)
on the documentation site.

- The [package entry point](../../index.ts) lists the root exports. The [request deduplicator](../../src/receipts.ts)
  implements execution, caller transactions, receipt pruning and recovery.
- The [configuration hook](../../configure.ts) publishes the request receipts migration.
- The [type declarations](../../src/types.ts) define operations, paired request identities, replay
  visibility and outcomes. Public types are also available through the package's `/types` subpath.
- The [exception declarations](../../src/errors.ts) define the constructors available through
  the package's `errors` namespace. The [error reference](errors.md) describes when they are raised.

From the repository root with Node.js 24 (24.11.1 or later) and the pinned pnpm version, install the documentation
tools with `pnpm install --frozen-lockfile`. Run `pnpm docs:dev` for a local preview or
`pnpm docs:build` for the static site. Both commands generate the TypeDoc pages. Open **Generated API** in
the sidebar to browse them at `/reference/api/` under the site's base path.

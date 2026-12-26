# Contributing

## Before you start

- For a bug, open an issue with a reproduction first, unless the fix is a one-line change.
- For a new feature or a behaviour change, open an issue to agree on the shape before writing code.
  This package keeps a small public surface on purpose.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md). Do not open a
  public issue.

## Local setup

You need Node.js 24 (24.11.1 or later) and pnpm. The repository pins Node 24 in `.nvmrc`; `better-sqlite3` is compiled
against it and the tests fail under other versions.

```sh
nvm use
pnpm install
pnpm quick:test
```

The standalone install and test suite do not require Account Kit. To run the optional
Account Kit integration with Node.js 24 (24.11.1 or later) and the pinned pnpm version:

```sh
bash bin/account_kit_integration.sh
pnpm build
bash bin/account_kit_integration.sh built
```

The fixture installs its own pinned dependencies in a temporary directory. CI runs both modes
with the standard and latest supported peers.

To test a packed Account Kit candidate without changing the fixture's release pin, set
`ACCOUNT_KIT_ARCHIVE` to the archive path:

```sh
ACCOUNT_KIT_ARCHIVE=/path/to/account-kit.tgz bash bin/account_kit_integration.sh both
```

The script prints the resolved archive path and SHA-256. The override applies only to the temporary
host, and candidate results do not establish behavior from a released Kit archive.

## Checks

Run the repository scripts, not the bare tools. They carry the flags used by CI.

| Script              | What it does                                                  |
| ------------------- | ------------------------------------------------------------- |
| `pnpm format:check` | Checks formatting on tracked files                            |
| `pnpm lint`         | Runs ESLint with the AdonisJS config (`--max-warnings 0`)     |
| `pnpm typecheck`    | Runs TypeScript without emitting                              |
| `pnpm quick:test`   | Runs the Japa test suite                                      |
| `pnpm test`         | Runs `pnpm quick:test` with coverage thresholds               |
| `pnpm check`        | Runs formatting, lint, typecheck and the covered SQLite suite |
| `pnpm build`        | Compiles to `build/` and copies stubs                         |
| `pnpm release`      | Builds, packs, and smoke-tests the release archive locally    |

## Documentation

Use Node.js 24 (24.11.1 or later) and the pinned pnpm version, then run `pnpm install --frozen-lockfile` from the
repository root.

| Script              | What it does                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| `pnpm docs:check`   | Checks local Markdown links, heading anchors and marked source examples directly in the checkout. |
| `pnpm docs:api`     | Generates TypeDoc Markdown under `docs/reference/api/`.                                           |
| `pnpm docs:dev`     | Generates the API pages and starts the Astro development server.                                  |
| `pnpm docs:build`   | Generates the API pages and builds the site into `docs/dist/`.                                    |
| `pnpm docs:preview` | Serves the built site locally with search enabled.                                                |

Run `pnpm docs:check` immediately after installation. The other documentation commands generate API
output from source and do not require a package build. Keep generated pages out of Git and link
authored Markdown to tracked files such as the [API overview](../docs/reference/api-overview.md).

`pnpm check:changed` selects `docs:check` and `docs:build` when Markdown, site configuration, API
sources or documentation tooling change. With `--static`, it still checks source Markdown and
reports the site build as skipped.

The docs workflow builds and uploads the site on pull requests. It deploys to GitHub Pages after
successful builds from pushes to `main` and manual runs on `main`. For the first deployment, set
the repository's **Settings → Pages → Source** to **GitHub Actions**. The build artifact is rooted
at `docs/dist/` and served under `/oss-adonisjs-duplicate-request-guard/`.

## PostgreSQL integration tests

`pnpm test` runs the SQLite suite and PostgreSQL driver-contract tests without a database service.
`pnpm test:pg` starts a disposable PostgreSQL 16 Docker container and also runs the real
PostgreSQL cases. Set `DB_PORT` or `DB_CONTAINER` to change the loopback port (55433) or
container name (`request-dedup-pg16`). For focused work, pass Japa arguments such as
`pnpm test:pg --files=tests/postgres.spec.ts`. For a persistent fixture, run `pnpm pg:start`
and `pnpm pg:stop` with the same container name.

The launcher uses Bash 3.2 or newer. To run managed fixtures concurrently, use both a distinct
container name and a distinct loopback port, for example
`DB_CONTAINER=request-dedup-pg16-alt DB_PORT=55434 pnpm test:pg`.

The managed launcher allows 30 seconds for container creation. Override that deadline in seconds
with `PG_CREATE_TIMEOUT_SECONDS` when needed.

## Built exports and packed consumers

`pnpm test:built-exports` checks every built export and declaration after `pnpm build`.
`pnpm test:consumer` packs the package and exercises isolated consumers against declared peer
floors and latest peers, using SQLite and PostgreSQL 16. Select a subset with
`pnpm test:consumer --profile=floor|latest|all --database=sqlite|pg|all`; both options default to
`all`. The managed PostgreSQL run uses loopback port `55451` and container name
`request-dedup-pg16`; set `DB_PORT` and `DB_CONTAINER` to choose another available port and name.
When running alongside another managed server, use distinct values for both options.
For an existing PostgreSQL 16 service, set `CONSUMER_PG_EXTERNAL=1` and provide `DB_DATABASE`
(plus `DB_HOST`, `DB_PORT`, `DB_USER` and `DB_PASSWORD` as needed). Consumer temporary files are
removed when the command exits.

Failure diagnostics identify the check, peer profile, database, and subprocess outcome when
available. An unexpected failure without a named check reports the phase alone. The gate keeps
raw exceptions, subprocess output, and environment values out of these diagnostics.

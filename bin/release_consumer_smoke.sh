#!/usr/bin/env bash
# Test the archive in a clean installed consumer, without Assembler.
set -euo pipefail

fixture=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../tests/fixtures/release_consumer" && pwd)
consumer=$(mktemp -d)
schema=''
schema_owner=''
cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM
  if [[ -n "$schema" ]]; then
    if ! DB_SCHEMA="$schema" SMOKE_SCHEMA_OWNER="$schema_owner" node --input-type=module >/dev/null 2>&1 <<'JS'
import pg from 'pg'
const schema = process.env.DB_SCHEMA
const client = new pg.Client({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
  connectionTimeoutMillis: 5_000,
  query_timeout: 10_000,
  statement_timeout: 10_000,
  lock_timeout: 5_000,
})
try {
  await client.connect()
  const { rows } = await client.query(
    "SELECT obj_description(oid, 'pg_namespace') AS owner FROM pg_namespace WHERE nspname = $1",
    [schema]
  )
  if (rows[0]?.owner === process.env.SMOKE_SCHEMA_OWNER) {
    await client.query(`DROP SCHEMA "${schema}" CASCADE`)
  }
} finally {
  await client.end()
}
JS
    then
      echo 'Could not remove the release smoke schema.' >&2
      if [[ "$status" == '0' ]]; then status=1; fi
    fi
  fi
  if ! rm -rf -- "$consumer"; then
    echo 'Could not remove the release smoke consumer directory.' >&2
    if [[ "$status" == '0' ]]; then status=1; fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cp -- "$fixture/"{consumer.ts,check_exit_codes.ts,adonisrc.ts,package.json,pnpm-workspace.yaml,tsconfig.json} "$consumer/"
mkdir -p -- "$consumer/bin" "$consumer/tests"
cp -- "$fixture/bin/test.ts" "$consumer/bin/test.ts"
cp -- "$fixture/tests/consumer.spec.ts" "$consumer/tests/consumer.spec.ts"
cp -- "${1:?Pass the path to the packed release candidate}" "$consumer/candidate.tgz"
cd -- "$consumer"
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
if (process.env.CORE_VERSION) manifest.dependencies['@adonisjs/core'] = process.env.CORE_VERSION
if (process.env.LUCID_VERSION) manifest.dependencies['@adonisjs/lucid'] = process.env.LUCID_VERSION
if (process.env.DB_CLIENT === 'pg') manifest.dependencies.pg = process.env.PG_VERSION ?? '^8.0.0'
writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n')
JS
pnpm install --no-frozen-lockfile
export DB_CLIENT="${DB_CLIENT:-better-sqlite3}"
if [[ "${DB_CLIENT:-}" == 'pg' ]]; then
  if [[ -z "${DB_DATABASE:-}" ]]; then
    echo 'DB_DATABASE is required for the PostgreSQL release smoke.' >&2
    exit 1
  fi
  schema="consumer_$(node -p "require('node:crypto').randomUUID().replaceAll('-', '')")"
  schema_owner=$(node -p "require('node:crypto').randomUUID()")
  export DB_SCHEMA="$schema"
  if ! SMOKE_SCHEMA_OWNER="$schema_owner" node --input-type=module 2>/dev/null <<'JS'
import pg from 'pg'
const schema = process.env.DB_SCHEMA
const owner = process.env.SMOKE_SCHEMA_OWNER
const client = new pg.Client({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
  connectionTimeoutMillis: 5_000,
  query_timeout: 10_000,
  statement_timeout: 10_000,
  lock_timeout: 5_000,
})
try {
  await client.connect()
  // Both statements commit atomically so the parent can identify its schema after interruption.
  await client.query(`CREATE SCHEMA "${schema}"; COMMENT ON SCHEMA "${schema}" IS '${owner}'`)
} finally {
  await client.end()
}
JS
  then
    echo 'Could not prepare the release smoke schema.' >&2
    exit 1
  fi
fi
pnpm smoke

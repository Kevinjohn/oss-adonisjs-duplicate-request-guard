#!/usr/bin/env bash
# Test the archive in a clean installed consumer, without Assembler.
set -euo pipefail

fixture=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../tests/fixtures/release_consumer" && pwd)
consumer=$(mktemp -d)
schema=''
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$schema" ]]; then
    if ! DB_SCHEMA="$schema" node --input-type=module >/dev/null 2>&1 <<'JS'
import pg from 'pg'
const client = new pg.Client({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
})
try {
  await client.connect()
  await client.query(`DROP SCHEMA IF EXISTS "${process.env.DB_SCHEMA}" CASCADE`)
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
cp -- "$fixture/"{consumer.ts,adonisrc.ts,package.json,pnpm-workspace.yaml,tsconfig.json} "$consumer/"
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
  if ! schema=$(node --input-type=module 2>/dev/null <<'JS'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
const schema = `consumer_${randomUUID().replaceAll('-', '')}`
const client = new pg.Client({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
})
try {
  await client.connect()
  await client.query(`CREATE SCHEMA "${schema}"`)
  console.log(schema)
} finally {
  await client.end()
}
JS
  ); then
    echo 'Could not prepare the release smoke schema.' >&2
    exit 1
  fi
  export DB_SCHEMA="$schema"
fi
pnpm smoke

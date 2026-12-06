#!/usr/bin/env bash
# Stage the guard and Kit tests together so they resolve the same AdonisJS peers.
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
fixture="$repo/tests/fixtures/account-kit"
mode=${1:-source}
account_kit_archive=${ACCOUNT_KIT_ARCHIVE:-}
case "$mode" in
  source) ;;
  built|both)
    if [[ ! -f "$repo/build/index.js" ]]; then
      echo 'Run pnpm build before testing the built guard.' >&2
      exit 1
    fi
    ;;
  *) echo 'Usage: bash bin/account_kit_integration.sh [source|built|both]' >&2; exit 1 ;;
esac
if [[ -n "$account_kit_archive" ]]; then
  if [[ ! -f "$account_kit_archive" ]]; then
    echo "Account Kit candidate archive not found: $account_kit_archive" >&2
    exit 1
  fi
  account_kit_archive=$(realpath -- "$account_kit_archive")
fi

host=$(mktemp -d)
trap 'rm -rf -- "$host"' EXIT
host_fixture="$host/tests/fixtures/account-kit"
mkdir -p -- "$host/bin" "$host/tests/helpers" "$host_fixture"
cp -- "$fixture/"{package.json,pnpm-lock.yaml,pnpm-workspace.yaml} "$host/"
cp -- "$fixture/tsconfig.json" "$host_fixture/"
cp -R -- "$fixture/tests" "$host_fixture/"
cp -- "$repo/bin/test.ts" "$host/bin/"
cp -- "$repo/tests/better_sqlite3.d.ts" "$host/tests/"
cp -- "$repo/tests/helpers/note_operation.ts" "$host/tests/helpers/"
cp -- "$repo/"{index.ts,configure.ts,tsconfig.json} "$host/"
cp -R -- "$repo/"{src,stubs} "$host/"
if [[ "$mode" != source ]]; then
  cp -R -- "$repo/build" "$host/"
fi

cd -- "$host"
if [[ -n "$account_kit_archive" ]]; then
  ACCOUNT_KIT_ARCHIVE="$account_kit_archive" node --input-type=module -e '
    import { createHash } from "node:crypto"
    import { readFile, writeFile } from "node:fs/promises"
    const manifest = JSON.parse(await readFile("package.json", "utf8"))
    manifest.devDependencies["@kevinjohn/adonisjs-account-kit"] = `file:${process.env.ACCOUNT_KIT_ARCHIVE}`
    await writeFile("package.json", `${JSON.stringify(manifest, null, 2)}\n`)
    // Hash with Node: sha256sum is missing on macOS.
    const digest = createHash("sha256").update(await readFile(process.env.ACCOUNT_KIT_ARCHIVE))
    console.log(`Account Kit candidate archive: ${process.env.ACCOUNT_KIT_ARCHIVE}`)
    console.log(`Account Kit candidate SHA-256: ${digest.digest("hex")}`)
  '
  pnpm install --no-frozen-lockfile
else
  pnpm install --frozen-lockfile
fi
if [[ ${ACCOUNT_KIT_LATEST_PEERS:-0} == 1 ]]; then
  pnpm update @adonisjs/assembler @adonisjs/core @adonisjs/lucid
fi
pnpm list --depth 0 @adonisjs/assembler @adonisjs/core @adonisjs/lucid @kevinjohn/adonisjs-account-kit
pnpm exec tsc --noEmit --project "$host_fixture/tsconfig.json"

cd -- "$host_fixture"
run_suite() {
  TEST_BUILT_GUARD="$1" node --import=@poppinss/ts-exec --enable-source-maps "$host/bin/test.ts"
}
if [[ "$mode" != built ]]; then
  run_suite 0
fi
if [[ "$mode" != source ]]; then
  run_suite 1
fi

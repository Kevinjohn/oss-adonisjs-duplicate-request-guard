#!/usr/bin/env bash
# Release gate shared by .github/workflows/release.yml and local dry runs.
# Writes the version and tarball name to $GITHUB_OUTPUT when run in Actions.
# Packs the working-tree candidate independently of demo and consumer archives.
set -euo pipefail
VERSION=$(node -p "require('./package.json').version")
if git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then
  echo "tag v$VERSION already exists" >&2; exit 1; fi
# Compare the version literally: its dots must not match any character.
awk -v h="## $VERSION - " 'index($0, h) == 1 && substr($0, length(h) + 1) ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ {f=1} END {exit !f}' CHANGELOG.md \
  || { echo "CHANGELOG.md has no '## $VERSION - YYYY-MM-DD' heading" >&2; exit 1; }
# The tarball is built from the working tree, so Unreleased entries would ship undocumented.
if awk '/^## Unreleased$/ {u=1; next} /^## / {u=0} u && NF {found=1} END {exit !found}' CHANGELOG.md; then
  echo "CHANGELOG.md has entries under '## Unreleased'; move them into the $VERSION section or bump the version" >&2
  exit 1; fi
PACKAGE_NAME=$(node -p "require('./package.json').name || ''")
EXPECTED_TARBALL=${SUITE_EXPECTED_TARBALL:-}
if [ -z "$EXPECTED_TARBALL" ] && [ -n "$PACKAGE_NAME" ]; then
  EXPECTED_TARBALL="${PACKAGE_NAME#@}-$VERSION.tgz"
  EXPECTED_TARBALL=${EXPECTED_TARBALL//\//-}
fi
rm -rf tmp/release && mkdir -p tmp/release
if [ -n "${SUITE_VERIFIED_ARCHIVE:-}" ]; then
  [ -f "$SUITE_VERIFIED_ARCHIVE" ] || { echo "Verified release archive is missing" >&2; exit 1; }
  [ -n "$EXPECTED_TARBALL" ] || { echo "Expected release archive name is missing" >&2; exit 1; }
  [ "$(basename "$SUITE_VERIFIED_ARCHIVE")" = "$EXPECTED_TARBALL" ] || {
    echo "Verified release archive must be named $EXPECTED_TARBALL" >&2; exit 1; }
  cp "$SUITE_VERIFIED_ARCHIVE" "tmp/release/$EXPECTED_TARBALL"
  TARBALL="tmp/release/$EXPECTED_TARBALL"
else
  pnpm build
  pnpm pack --pack-destination tmp/release >/dev/null
  archives=(tmp/release/*.tgz)
  [ -f "${archives[0]}" ] && [ "${#archives[@]}" -eq 1 ] || {
    echo "Expected one release archive from pnpm pack" >&2; exit 1; }
  TARBALL=${archives[0]}
fi
bash bin/smoke_packed.sh "$TARBALL"
if ! DIGEST=$(shasum -a 256 "$TARBALL" | cut -d' ' -f1) ||
  [[ ! "$DIGEST" =~ ^[0-9a-fA-F]{64}$ ]]; then
  echo "Could not calculate a valid SHA-256 digest for $TARBALL" >&2
  exit 1
fi
SHA256=$DIGEST
if [ -n "${SUITE_VERIFIED_SHA256:-}" ] && [ "$SHA256" != "$SUITE_VERIFIED_SHA256" ]; then
  echo 'Verified release archive SHA-256 does not match the readiness gate' >&2; exit 1
fi
GITHUB_REPOSITORY_PATH=${GITHUB_REPOSITORY:-$(git remote get-url origin | sed -E 's#.*github.com[:/]##; s#\.git$##')}
awk -v h="## $VERSION - " 'index($0, h) == 1 {p=1; next} /^## / {p=0} p' CHANGELOG.md > tmp/release/notes.md
printf '\n## Install\n\n```sh\npnpm add https://github.com/%s/releases/download/v%s/%s\n```\n\nSHA-256: `%s`\n' \
  "$GITHUB_REPOSITORY_PATH" "$VERSION" "$(basename "$TARBALL")" "$DIGEST" >> tmp/release/notes.md
NOTES_SHA256=$(shasum -a 256 tmp/release/notes.md | cut -d' ' -f1)
COMMIT=${GITHUB_SHA:-}
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  { echo "version=$VERSION"; echo "tarball=$(basename "$TARBALL")"; echo "sha256=$SHA256"; echo "commit=$COMMIT"; echo "notes_sha256=$NOTES_SHA256"; } >> "$GITHUB_OUTPUT"; fi
echo "ready: v$VERSION $TARBALL"

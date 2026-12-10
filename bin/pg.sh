#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd -P)"
name="${DB_CONTAINER:-request-dedup-pg16}"
port="${DB_PORT:-55433}"
image=postgres:16
owner_label=org.kevinjohn.request-dedup.worktree
mode_label=org.kevinjohn.request-dedup.mode
invocation_label=org.kevinjohn.request-dedup.invocation
invocation_id="${BASHPID}-${RANDOM}-${RANDOM}"
command="${1:-}"

fail() { echo "$*" >&2; exit 1; }

case "$command" in
  start|stop) [ "$#" -eq 1 ] || fail 'Usage: pg.sh {start|stop|test [arguments]}' ;;
  test) shift ;;
  *) fail 'Usage: pg.sh {start|stop|test [arguments]}' ;;
esac
if ! [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
  fail 'DB_PORT must be an integer from 1 to 65535'
fi
[[ "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]+$ ]] || fail 'DB_CONTAINER must be a Docker container name'
cd "$root"

if [ "$command" = stop ]; then
  ids="$(docker container ls -aq --no-trunc --filter "name=^/${name//./[.]}$" \
    --filter "label=$owner_label=$root" --filter "label=$mode_label=start")"
  if [ -n "$ids" ]; then docker container rm -fv "$ids"; fi
  exit
fi

container=''
child=''
create_output=''
retain_container=false
pending_signal=''
changing_child=false

# ShellCheck does not follow the EXIT trap into cleanup.
# shellcheck disable=SC2329
remove_invocation_container() {
  local ids
  ids="$(docker container ls -aq --no-trunc --filter "label=$owner_label=$root" \
    --filter "label=$invocation_label=$invocation_id")" || return 1
  if [ -n "$ids" ]; then
    local -a container_ids=()
    mapfile -t container_ids <<<"$ids"
    docker container rm -fv "${container_ids[@]}" >/dev/null
  fi
}

signal_status() {
  case "$1" in
    HUP) echo 129 ;;
    INT) echo 130 ;;
    TERM) echo 143 ;;
  esac
}

# ShellCheck does not follow the HUP, INT and TERM traps.
# shellcheck disable=SC2329
handle_signal() {
  if [ "$changing_child" = true ]; then
    if [ -z "$pending_signal" ]; then pending_signal="$(signal_status "$1")"; fi
  else
    exit "$(signal_status "$1")"
  fi
}

start_child() {
  changing_child=true
  "$@" &
  child=$!
  changing_child=false
  if [ -n "$pending_signal" ]; then exit "$pending_signal"; fi
}

stop_child() {
  local attempt
  if kill -TERM -- "-$child" 2>/dev/null; then
    for ((attempt = 0; attempt < 50; attempt++)); do
      if ! kill -0 -- "-$child" 2>/dev/null; then break; fi
      sleep 0.1
    done
    if (( attempt == 50 )); then kill -KILL -- "-$child" 2>/dev/null || true; fi
  fi
  wait "$child" 2>/dev/null || true
  child=''
}

wait_for_child() {
  local result=0
  wait "$child" || result=$?
  changing_child=true
  stop_child
  changing_child=false
  if [ -n "$pending_signal" ]; then exit "$pending_signal"; fi
  return "$result"
}

# ShellCheck does not follow the EXIT trap into this function.
# shellcheck disable=SC2329
cleanup() {
  local result=$1
  trap - EXIT
  trap '' HUP INT TERM
  if [ -n "$child" ]; then stop_child; fi
  if [ -n "$create_output" ] && ! rm -f -- "$create_output"; then
    echo "Could not remove PostgreSQL create output for invocation $invocation_id" >&2
    if [ "$result" -eq 0 ]; then result=1; fi
  fi
  if [ -n "$container" ] && ! docker container rm -fv "$container" >/dev/null; then
    echo "Cleanup failed for PostgreSQL container $container" >&2
    if [ "$result" -eq 0 ]; then result=1; fi
  elif [ -z "$container" ] && [ "$retain_container" != true ] && ! remove_invocation_container; then
    echo "Cleanup failed for PostgreSQL invocation $invocation_id" >&2
    if [ "$result" -eq 0 ]; then result=1; fi
  fi
  exit "$result"
}
trap 'cleanup "$?"' EXIT
trap 'handle_signal HUP' HUP
trap 'handle_signal INT' INT
trap 'handle_signal TERM' TERM
set -m

if ! docker image inspect "$image" >/dev/null 2>&1; then
  start_child docker image pull "$image"
  wait_for_child
fi

create_output="$(mktemp "${TMPDIR:-/tmp}/request-dedup-pg-create.XXXXXX")"
start_child docker container create --pull=never --name "$name" \
  --label "$owner_label=$root" --label "$invocation_label=$invocation_id" \
  --label "$mode_label=$command" --publish "127.0.0.1:$port:5432" \
  --env POSTGRES_USER=package_test --env POSTGRES_PASSWORD=package_test \
  --env POSTGRES_DB=package_test "$image" >"$create_output"
deadline=$((SECONDS + 30))
while kill -0 "$child" 2>/dev/null; do
  if (( SECONDS >= deadline )); then fail "Docker did not finish creating $name within 30 seconds"; fi
  sleep 0.1
done
if wait_for_child; then :; else exit "$?"; fi
candidate=''
IFS= read -r candidate <"$create_output" || true
if [[ "$candidate" =~ ^[[:xdigit:]]{12,64}$ ]]; then
  container="$candidate"
else
  fail "Docker did not return a valid container ID for $name"
fi
rm -f -- "$create_output"
create_output=''
docker container start "$container" >/dev/null

ready=false
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -t 1 -U package_test -d package_test; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  docker container logs "$container" >&2
  fail "PostgreSQL 16 failed to become ready in $name"
fi
docker exec "$container" postgres --version
echo "PostgreSQL listening on 127.0.0.1:$port ($name)"

if [ "$command" = start ]; then
  retain_container=true
  container=''
  exit
fi

# Managed tests use only the connection settings of their container.
for variable in $(compgen -v PG); do unset "$variable"; done
export DB_CLIENT=pg DB_HOST=127.0.0.1 DB_PORT="$port"
export DB_USER=package_test DB_PASSWORD=package_test DB_DATABASE=package_test
if [ "$#" -eq 0 ]; then
  test_script='test'
else
  test_script='quick:test'
fi
start_child pnpm "$test_script" "$@"
if wait_for_child; then result=0; else result=$?; fi
exit "$result"

#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd -P)"
name="${DB_CONTAINER:-request-dedup-pg16}"
port="${DB_PORT:-55433}"
image=postgres:16
owner_label=org.kevinjohn.request-dedup.worktree
mode_label=org.kevinjohn.request-dedup.mode
invocation_label=org.kevinjohn.request-dedup.invocation
invocation_id="$$-${RANDOM}-${RANDOM}"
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

container=''
child=''
create_output=''
lookup_output=''
retain_container=false
pending_signal=''
changing_child=false

# ShellCheck does not follow the EXIT trap into cleanup.
# shellcheck disable=SC2329
remove_invocation_container() {
  local ids
  run_docker 5 container ls -aq --no-trunc --filter "label=$owner_label=$root" \
    --filter "label=$invocation_label=$invocation_id" >"$lookup_output" || return 1
  while IFS= read -r ids; do
    if [ -n "$ids" ]; then run_docker 5 container rm -fv "$ids" >/dev/null || return 1; fi
  done <"$lookup_output"
}

# shellcheck disable=SC2329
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

# Bash waits interruptibly on tracked Docker clients. Bound host-side CLI calls even when the
# Docker daemon cannot start the executable that would enforce its own deadline.
run_docker() {
  local limit=$1 deadline result=0
  shift
  start_child docker "$@"
  if (( limit > 0 )); then
    deadline=$((SECONDS + limit))
    while kill -0 "$child" 2>/dev/null; do
      if (( SECONDS >= deadline )); then
        stop_child
        echo "Docker $1 $2 did not finish within $limit seconds" >&2
        return 124
      fi
      sleep 0.1
    done
  fi
  wait_for_child || result=$?
  return "$result"
}

# ShellCheck does not follow the EXIT trap into this function.
# shellcheck disable=SC2329
cleanup() {
  local result=$1
  trap - EXIT
  trap '' HUP INT TERM
  pending_signal=''
  if [ -n "$child" ]; then stop_child; fi
  if [ -n "$create_output" ] && ! rm -f -- "$create_output"; then
    echo "Could not remove PostgreSQL create output for invocation $invocation_id" >&2
    if [ "$result" -eq 0 ]; then result=1; fi
  fi
  if [ -n "$container" ] && ! run_docker 5 container rm -fv "$container" >/dev/null; then
    echo "Cleanup failed for PostgreSQL container $container" >&2
    if [ "$result" -eq 0 ]; then result=1; fi
  elif [ -z "$container" ] && [ "$retain_container" != true ] &&
      [ -n "$lookup_output" ] && ! remove_invocation_container; then
    echo "Cleanup failed for PostgreSQL invocation $invocation_id" >&2
    if [ "$result" -eq 0 ]; then result=1; fi
  fi
  if [ -n "$lookup_output" ]; then rm -f -- "$lookup_output"; fi
  exit "$result"
}
trap 'cleanup "$?"' EXIT
trap 'handle_signal HUP' HUP
trap 'handle_signal INT' INT
trap 'handle_signal TERM' TERM
set -m

if [ "$command" = stop ]; then
  retain_container=true
  lookup_output="$(mktemp "${TMPDIR:-/tmp}/request-dedup-pg-lookup.XXXXXX")"
  run_docker 5 container ls -aq --no-trunc --filter "name=^/${name//./[.]}$" \
    --filter "label=$owner_label=$root" --filter "label=$mode_label=start" >"$lookup_output"
  while IFS= read -r id; do
    if [ -n "$id" ]; then run_docker 5 container rm -fv "$id"; fi
  done <"$lookup_output"
  exit
fi

if run_docker 10 image inspect "$image" >/dev/null 2>&1; then
  :
elif [ "$?" -eq 124 ]; then
  fail "Docker image inspection did not finish for $image"
else
  run_docker 300 image pull "$image"
fi

create_limit="${PG_CREATE_TIMEOUT_SECONDS:-30}"
[[ "$create_limit" =~ ^[1-9][0-9]{0,2}$ ]] || fail 'PG_CREATE_TIMEOUT_SECONDS must be between 1 and 999'
lookup_output="$(mktemp "${TMPDIR:-/tmp}/request-dedup-pg-lookup.XXXXXX")"
create_output="$(mktemp "${TMPDIR:-/tmp}/request-dedup-pg-create.XXXXXX")"
run_docker "$create_limit" container create --pull=never --name "$name" \
  --label "$owner_label=$root" --label "$invocation_label=$invocation_id" \
  --label "$mode_label=$command" --publish "127.0.0.1:$port:5432" \
  --env POSTGRES_USER=package_test --env POSTGRES_PASSWORD=package_test \
  --env POSTGRES_DB=package_test "$image" >"$create_output"
candidate=''
IFS= read -r candidate <"$create_output" || true
if [[ "$candidate" =~ ^[[:xdigit:]]{12,64}$ ]]; then
  container="$candidate"
else
  fail "Docker did not return a valid container ID for $name"
fi
rm -f -- "$create_output"
create_output=''
run_docker 30 container start "$container" >/dev/null

ready=false
for ((attempt = 0; attempt < 30; attempt++)); do
  if run_docker 5 exec "$container" pg_isready -q -h 127.0.0.1 -t 1 -U package_test -d package_test; then
    ready=true
    break
  elif [ "$?" -eq 124 ]; then
    fail "Docker did not finish checking PostgreSQL readiness in $name"
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  run_docker 5 container logs "$container" >&2 || true
  fail "PostgreSQL 16 failed to become ready in $name"
fi
run_docker 5 exec "$container" postgres --version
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

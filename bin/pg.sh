#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd -P)"
name="${DB_CONTAINER:-request-dedup-pg16}"
port="${DB_PORT:-55433}"
owner_label=org.kevinjohn.request-dedup.worktree
mode_label=org.kevinjohn.request-dedup.mode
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
# ShellCheck does not follow the EXIT trap into this function.
# shellcheck disable=SC2329
cleanup() {
  local result=$1 attempt
  trap - EXIT
  trap '' HUP INT TERM
  if [ -n "$child" ]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    for ((attempt = 0; attempt < 50; attempt++)); do
      if ! kill -0 -- "-$child" 2>/dev/null; then break; fi
      sleep 0.1
    done
    kill -KILL -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  if [ -n "$container" ] && ! docker container rm -fv "$container" >/dev/null; then
    echo "Cleanup failed for PostgreSQL container $container" >&2
    if [ "$result" -eq 0 ]; then result=1; fi
  fi
  exit "$result"
}
trap 'cleanup "$?"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

container="$(docker container create --name "$name" --label "$owner_label=$root" \
  --label "$mode_label=$command" --publish "127.0.0.1:$port:5432" \
  --env POSTGRES_USER=package_test --env POSTGRES_PASSWORD=package_test \
  --env POSTGRES_DB=package_test postgres:16)"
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
set -m
pnpm "$test_script" "$@" &
child=$!
if wait "$child"; then result=0; else result=$?; fi
child=''
exit "$result"

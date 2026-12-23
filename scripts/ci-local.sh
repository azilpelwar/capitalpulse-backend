#!/usr/bin/env bash
# The checks from .github/workflows/ci.yml, side by side, on this machine.
# Used by .githooks/pre-push; run it by hand any time (`yarn ci:local`).
#
# Database suites use a throwaway Postgres container on a random local port,
# never the database in .env. Without Docker they are skipped and CI runs them.
set -uo pipefail
cd "$(dirname "$0")/.."

IMAGE=pgvector/pgvector:pg16
SHARDS=3
export SLS_TELEMETRY_DISABLED=1
# Same time zone and language on every machine, like CI. To try another zone:
# `TZ=Asia/Kolkata yarn ci:local`.
export TZ="${TZ:-UTC}"
# Node reads the name; bash warns when the machine doesn't have that locale.
{ export LC_ALL=en_US.UTF-8; } 2>/dev/null

logs=$(mktemp -d)
container=
pids=()
names=()
cleanup() {
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null; done
  [ -z "$container" ] || docker rm -f "$container" >/dev/null 2>&1
  rm -rf "$logs"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

docker_ready() { docker info >/dev/null 2>&1; }

# Cloud sessions have Docker installed but not running. On a laptop, Docker
# Desktop is left alone.
start_docker() {
  command -v docker >/dev/null || return 1
  docker_ready && return 0
  [ "$(uname)" = Linux ] && [ "$(id -u)" = 0 ] && command -v dockerd >/dev/null || return 1
  echo 'Starting Docker...'
  nohup dockerd >/tmp/dockerd.log 2>&1 &
  disown
  for _ in $(seq 30); do docker_ready && return 0; sleep 1; done
  return 1
}

start_postgres() {
  start_docker || return 1
  container=$(docker run -d --rm -p 127.0.0.1::5432 \
    -e POSTGRES_PASSWORD=postgres --tmpfs /var/lib/postgresql/data \
    "$IMAGE" -c fsync=off -c full_page_writes=off) || { container=; return 1; }
  DB_PORT=$(docker port "$container" 5432/tcp | head -1 | sed 's/.*://')
  [ -n "$DB_PORT" ] || return 1
  for _ in $(seq 60); do
    docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres && return 0
    sleep 0.5
  done
  return 1
}

# start <name> <command...>: run in the background, output kept for failures.
start() {
  local name=$1
  shift
  ("$@") >"$logs/${#names[@]}" 2>&1 &
  pids+=($!)
  names+=("$name")
}

# One database gets the schema and migrations; every suite gets its own copy.
# Migrating several at once fails now and then ("tuple concurrently updated"),
# because roles and grants are shared by the whole server.
create_template() {
  docker exec "$container" createdb -U postgres ci_template && DB_NAME=ci_template yarn -s db:ci-setup
}

# with_db <database> <command...>: run with a copy of the migrated database.
with_db() {
  export DB_NAME=$1
  shift
  if [ "$have_db" = true ]; then
    docker exec "$container" createdb -U postgres -T ci_template "$DB_NAME" || return 1
  fi
  "$@"
}

market_data() {
  cd jobs/market-data || return 1
  npm ci --no-audit --no-fund && npm run typecheck && npm test
}

# Same placeholders as ci.yml. No AWS calls.
package_stack() {
  export EC2_HOST=localhost DB_PORT=5432 DB_NAME=portfolio_ai DB_USER=postgres DB_PASSWORD=postgres \
    DB_SSL=false DB_POOL_MAX=5 DB_POOL_MIN=1 DB_IDLE_TIMEOUT=10000 DB_CONNECTION_TIMEOUT=10000 \
    CLERK_JWT_PUBLIC_KEY=ci-placeholder CLERK_FRONTEND_API=ci-placeholder \
    CLERK_WEBHOOK_SECRET=whsec_ci-placeholder PLAID_CLIENT_ID=ci-placeholder \
    PLAID_SECRET=ci-placeholder PLAID_ENV=sandbox PLAID_REDIRECT_URI=http://localhost/plaid
  yarn -s build:cas && npx serverless package --stage dev && node scripts/check-cloudwatch-alarms.js
}

have_db=false
# Whatever this shell points at, the tests must not see it.
unset CI RUN_DB_SMOKE "${!DB_@}"
if start_postgres; then
  have_db=true
  export CI=true DB_HOST=127.0.0.1 DB_PORT DB_USER=postgres DB_PASSWORD=postgres DB_SSL=false
  if ! create_template >"$logs/setup" 2>&1; then
    echo 'FAILED  Schema and migrations'
    cat "$logs/setup"
    exit 1
  fi
else
  echo 'No Docker, so the database tests are skipped here. CI runs them.'
fi

start 'Typecheck' yarn -s typecheck
start 'Eval against the mock' yarn -s eval
start 'Package and alarm check' package_stack
start 'Market-data job' with_db ci_jobs market_data
for shard in $(seq "$SHARDS"); do
  start "Tests $shard/$SHARDS" with_db "ci_tests_$shard" yarn -s test --shard="$shard/$SHARDS"
done

failed=0
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then
    echo "ok      ${names[$i]}"
  else
    failed=1
    echo "FAILED  ${names[$i]}"
    cat "$logs/$i"
  fi
done
exit "$failed"

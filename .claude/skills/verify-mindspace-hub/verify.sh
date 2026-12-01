#!/usr/bin/env bash
# Mindspace Hub verification harness. Usage is in SKILL.md next to this file.
#   verify.sh up | doctor | down | cli <name> <cmd...> | bru [path] | browse | run-dir
set -euo pipefail

SKILL=$(cd "$(dirname "$0")" && pwd)
ROOT=$(git -C "$SKILL" rev-parse --show-toplevel)
# One knob per parallel lane: MSV_OFFSET=10 moves every port by 10 and renames the instance.
OFF=${MSV_OFFSET:-0}
API_PORT=$((3160 + OFF)) WEB_PORT=$((5273 + OFF)) CDP_PORT=$((9333 + OFF)) PG_PORT=$((5560 + OFF)) REDIS_PORT=$((6490 + OFF))
NAME=mshub-verify$([[ $OFF == 0 ]] || echo "-$OFF")
PROJECT=mindspace-hub-verify$([[ $OFF == 0 ]] || echo "-$OFF") SESSION=$NAME BU_DAEMON=$NAME
STATE=$ROOT/.verify/$NAME           # this instance: env, Chromium profile. Removed by `down`.
EVIDENCE=$ROOT/.verify-evidence     # proof from every run. Never removed by this script.
BRU=(pnpm dlx @usebruno/cli@4.4.0)
BROWSER_USE=(uvx --from browser-use==1.0.9 browser-use)

# HEAD plus a hash of uncommitted app changes: tells doctor whether the running code is still the tree's.
build_id() { echo "$(git -C "$ROOT" rev-parse --short HEAD)+$(git -C "$ROOT" diff HEAD -- apps packages | shasum | cut -c1-8)"; }
compose() { POSTGRES_PORT=$PG_PORT REDIS_PORT=$REDIS_PORT docker compose -p "$PROJECT" -f "$ROOT/docker-compose.yml" "$@"; }
run_dir() { cat "$STATE/run" 2>/dev/null || { echo "no instance: run '$0 up' first" >&2; exit 1; }; }
chrome_bin() { (cd "$ROOT/packages/ui" && node -e "import('playwright').then(p => console.log(p.chromium.executablePath()))"); }
window() { tmux new-window -d -t "$SESSION" -n "$1" "$2"; }
wait_for() { for _ in $(seq 1 90); do curl -fsS -o /dev/null "$2" 2>/dev/null && return 0; sleep 1; done; echo "timed out waiting for $1 ($2)" >&2; return 1; }

up() {
  if tmux has-session -t "$SESSION" 2>/dev/null; then echo "already running; use doctor, or down first" >&2; exit 1; fi
  local run="$EVIDENCE/$(date +%Y%m%d-%H%M%S)-$NAME"
  mkdir -p "$STATE" "$run"
  echo "$run" >"$STATE/run"
  build_id >"$STATE/build"
  cat >"$STATE/env" <<EOF
DATABASE_URL=postgres://mindspace_app:mindspace_app@localhost:$PG_PORT/mindspace
MIGRATION_DATABASE_URL=postgres://mindspace:mindspace@localhost:$PG_PORT/mindspace
REDIS_URL=redis://localhost:$REDIS_PORT
PORT=$API_PORT
HOST=127.0.0.1
PUBLIC_URL=http://127.0.0.1:$WEB_PORT
SECRETS_KEY=$(openssl rand -base64 32)
SECRETS_KEY_VERSION=1
EOF
  compose up -d --wait
  (set -a; . "$STATE/env"; cd "$ROOT" && pnpm db:migrate) >"$run/migrate.log" 2>&1
  tmux new-session -d -s "$SESSION" -n shell -c "$ROOT"
  window api "cd '$ROOT/apps/server' && node --env-file='$STATE/env' src/server.ts 2>&1 | tee '$run/api.log'"
  window worker "cd '$ROOT/apps/server' && node --env-file='$STATE/env' src/worker.ts 2>&1 | tee '$run/worker.log'"
  window web "cd '$ROOT/apps/web' && PORT=$API_PORT pnpm exec vite --host 127.0.0.1 --port $WEB_PORT --strictPort 2>&1 | tee '$run/web.log'"
  window chrome "'$(chrome_bin)' --headless=new --remote-debugging-port=$CDP_PORT --user-data-dir='$STATE/chrome' --window-size=1280,900 --no-first-run --no-default-browser-check about:blank 2>'$run/chrome.log'"
  wait_for api "http://127.0.0.1:$API_PORT/health"
  wait_for web "http://127.0.0.1:$WEB_PORT/"
  wait_for chromium "http://127.0.0.1:$CDP_PORT/json/version"
  echo "up: api :$API_PORT, web :$WEB_PORT, chromium CDP :$CDP_PORT, postgres :$PG_PORT, redis :$REDIS_PORT"
  echo "evidence: $run"
}

# Is the pid listening on $1 a descendant of one of our tmux panes?
owned() {
  local pid panes p
  pid=$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1) || true
  [[ -n $pid ]] || return 1
  panes=" $(tmux list-panes -s -t "$SESSION" -F '#{pane_pid}' | tr '\n' ' ') "
  p=$pid
  while [[ -n $p && $p != 1 ]]; do [[ $panes == *" $p "* ]] && return 0; p=$(ps -o ppid= -p "$p" | tr -d ' '); done
  return 1
}

doctor() {
  local bad=0 c
  check() { if eval "$2" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1"; bad=1; fi; }
  check "tmux session $SESSION" "tmux has-session -t $SESSION"
  for c in postgres redis; do
    check "$c container healthy" "[[ \$(docker inspect -f '{{.State.Health.Status}}' \$(compose ps -q $c)) == healthy ]]"
  done
  check "api :$API_PORT owned by this instance" "owned $API_PORT"
  check "api /health is {ok:true}" "curl -fsS http://127.0.0.1:$API_PORT/health | grep -q '\"ok\":true'"
  check "web :$WEB_PORT owned by this instance" "owned $WEB_PORT"
  check "web serves Mindspace Hub" "curl -fsS http://127.0.0.1:$WEB_PORT/ | grep -q '<title>Mindspace Hub</title>'"
  check "web proxies /v1 to this api" "curl -fsS http://127.0.0.1:$WEB_PORT/v1/connectors | grep -q connectors"
  check "chromium CDP :$CDP_PORT owned by this instance" "owned $CDP_PORT"
  check "worker listening" "grep -q 'worker listening' \"\$(run_dir)/worker.log\""
  local built; built=$(cat "$STATE/build" 2>/dev/null || echo none)
  if [[ $built == "$(build_id)" ]]; then echo "ok   app code unchanged since launch ($built)"
  else echo "warn app code changed since launch ($built -> $(build_id)); the api and worker don't reload: down, then up"; fi
  return $bad
}

down() {
  tmux kill-session -t "$SESSION" 2>/dev/null || true
  BU_NAME=$BU_DAEMON "${BROWSER_USE[@]}" --reload >/dev/null 2>&1 || true  # stops the named daemon only
  compose down -v --remove-orphans 2>/dev/null || true
  local run; run=$(cat "$STATE/run" 2>/dev/null || true)
  rm -rf "$STATE"; rmdir "$ROOT/.verify" 2>/dev/null || true
  echo "down. evidence kept: ${run:-$EVIDENCE}"
}

# cli <name> <cmd...>: run a terminal command at the repo root against this
# instance's env. The transcript goes to cli-<name>.log, and the exit code to cli.tsv.
cli() {
  local name=$1 run code; shift
  run=$(run_dir)
  set +e
  (set -a; . "$STATE/env"; set +a; cd "$ROOT" && "$@") 2>&1 | tee "$run/cli-$name.log"
  code=${PIPESTATUS[0]}
  set -e
  printf '%s\t%s\t%s\n' "$name" "$code" "$*" >>"$run/cli.tsv"
  echo "exit $code -> $run/cli-$name.log"
  return "$code"
}

# bru [path]: run the Bruno collection (or one folder or request in it) against this instance.
bru() {
  local run; run=$(run_dir)
  cd "$SKILL/bruno"
  "${BRU[@]}" run "${1:-.}" -r --env verify --env-var "baseUrl=http://127.0.0.1:$API_PORT" \
    --reporter-json "$run/bruno.json" --reporter-junit "$run/bruno.xml" 2>&1 | grep -v -e 'Progress: ' -e '^Packages: ' | tee "$run/bruno.log"
  return "${PIPESTATUS[0]}"
}

# browse: Python on stdin, run by browser-use against this instance's own Chromium (never your Chrome).
browse() {
  local run; run=$(run_dir)
  MSV_WEB="http://127.0.0.1:$WEB_PORT" MSV_API="http://127.0.0.1:$API_PORT" MSV_EVIDENCE="$run" \
    BU_NAME=$BU_DAEMON BU_CDP_URL="http://127.0.0.1:$CDP_PORT" BH_TAB_MARKER=0 BROWSER_USE_NO_UPDATE_CHECK=1 \
    "${BROWSER_USE[@]}" < <(cat "$SKILL/browse_helpers.py" -)
}

case ${1:-} in
  up | doctor | down | bru | browse) cmd=$1; shift; "$cmd" "$@" ;;
  cli) shift; cli "$@" ;;
  run-dir) run_dir ;;
  *) sed -n '2,3p' "$0"; exit 2 ;;
esac

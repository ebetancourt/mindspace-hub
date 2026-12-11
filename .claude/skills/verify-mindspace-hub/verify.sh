#!/usr/bin/env bash
# Mindspace Hub verification harness. Usage is in SKILL.md next to this file.
#   verify.sh up | doctor | down | env | cli <name> <cmd...> | bru [path] | browse | drive <feature>|--all | run-dir
#   verify.sh prod-up | prod-down; then bru, browse, drive and env take --prod to target that containerised stack
set -euo pipefail

SKILL=$(cd "$(dirname "$0")" && pwd)
ROOT=$(git -C "$SKILL" rev-parse --show-toplevel)
# One knob per parallel lane: MSV_OFFSET=10 moves every port by 10 and renames the instance.
OFF=${MSV_OFFSET:-0}
[[ $OFF =~ ^[0-9]{1,3}$ ]] || { echo "MSV_OFFSET must be an integer from 0 to 999" >&2; exit 2; }
OFF=$((10#$OFF))                    # "010" is 10, not octal 8
API_PORT=$((3160 + OFF)) WEB_PORT=$((5273 + OFF)) CDP_PORT=$((9333 + OFF)) PG_PORT=$((5560 + OFF)) REDIS_PORT=$((6490 + OFF))
STORYBOOK_PORT=$((6106 + OFF)) BROWSER_PORT=$((3570 + OFF)) UPSTREAM_PORT=$((7160 + OFF))   # UPSTREAM: fake-upstream.ts, the fake Google, Todoist and Karakeep
# COOKIE: fake-cookie-site.ts, the "Test site" connector's site. SIGNIN: a host Chromium (Playwright server) for the API's
# live sign-in, because the browser service refuses loopback by design and so can't reach the fake site.
COOKIE_PORT=$((7460 + OFF)) SIGNIN_PORT=$((7660 + OFF))
# prod-up: deploy/compose.yaml (the production images) behind Caddy on https://localhost:HTTPS, with its own fake upstream.
HTTPS_PORT=$((8443 + OFF)) PROD_UPSTREAM_PORT=$((7860 + OFF))
PROD=   # set by --prod
NAME=mshub-verify$([[ $OFF == 0 ]] || echo "-$OFF")   # tmux session and browser-use daemon
PROJECT=mindspace-hub-verify$([[ $OFF == 0 ]] || echo "-$OFF")
T="=$NAME"                          # exact tmux target: a bare name would prefix-match another lane's session
STATE=$ROOT/.verify/$NAME           # this instance: env, Chromium profile. Removed by `down`.
EVIDENCE=$ROOT/.verify-evidence     # proof from every run. Never removed by this script.
BRU=(pnpm dlx @usebruno/cli@4.4.0)
BROWSER_USE=(uvx --from browser-use==1.0.9 browser-use)

# HEAD plus a hash of uncommitted and untracked app files: tells doctor whether the running code is still the tree's.
build_id() {
  local h
  h=$({ git -C "$ROOT" diff HEAD -- apps packages; git -C "$ROOT" ls-files -o --exclude-standard -- apps packages | (cd "$ROOT" && git hash-object --stdin-paths); } | shasum | cut -c1-8)
  echo "$(git -C "$ROOT" rev-parse --short HEAD)+$h"
}
prod_compose() { HTTPS_PORT=$HTTPS_PORT PROD_UPSTREAM_PORT=$PROD_UPSTREAM_PORT SKILL=$SKILL docker compose -p "$PROJECT-prod" -f "$ROOT/deploy/compose.yaml" -f "$SKILL/compose.prod.yaml" --env-file "$STATE/prod.env" "$@"; }
compose() { POSTGRES_PORT=$PG_PORT REDIS_PORT=$REDIS_PORT BROWSER_PORT=$BROWSER_PORT docker compose -p "$PROJECT" -f "$ROOT/docker-compose.yml" "$@"; }
run_dir() { cat "$STATE/run" 2>/dev/null || { echo "no instance $NAME: run '$0 up' first" >&2; exit 1; }; }
chrome_bin() { (cd "$ROOT/packages/ui" && node -e "import('playwright').then(p => console.log(p.chromium.executablePath()))"); }
window() { tmux new-window -d -t "$T:" -n "$1" "$2"; }
wait_for() { for _ in $(seq 1 90); do curl -fsS -o /dev/null "$2" 2>/dev/null && return 0; sleep 1; done; echo "timed out waiting for $1 ($2)" >&2; return 1; }
wait_port() { for _ in $(seq 1 90); do owned "$2" && return 0; sleep 1; done; echo "timed out waiting for $1 (:$2)" >&2; return 1; }

# What drives and snippets need to address this instance. `eval "$(verify.sh env)"` in your shell; cli exports it too.
env_vars() {
  local k v
  for k in NAME PROJECT API WEB CDP PG_PORT REDIS_PORT UPSTREAM STORYBOOK_PORT BROWSER_WS COOKIE_SITE SIGNIN_BROWSER_WS RUN CACERT; do
    case $k in
      NAME) v=$NAME ;; PROJECT) v=$PROJECT${PROD:+-prod} ;; CACERT) v=${PROD:+$STATE/prod-ca.crt} ;;
      API | WEB) if [[ $PROD ]]; then v=https://localhost:$HTTPS_PORT; elif [[ $k == API ]]; then v=http://127.0.0.1:$API_PORT; else v=http://127.0.0.1:$WEB_PORT; fi ;;
      CDP) v=http://127.0.0.1:$CDP_PORT ;; UPSTREAM) v=http://127.0.0.1:$([[ $PROD ]] && echo "$PROD_UPSTREAM_PORT" || echo "$UPSTREAM_PORT") ;; PG_PORT) v=$PG_PORT ;; REDIS_PORT) v=$REDIS_PORT ;;
      STORYBOOK_PORT) v=$STORYBOOK_PORT ;; BROWSER_WS) v=ws://127.0.0.1:$BROWSER_PORT/ ;; RUN) v=$(cat "$STATE/run") ;;
      COOKIE_SITE) v=http://127.0.0.1:$COOKIE_PORT ;; SIGNIN_BROWSER_WS) v=ws://127.0.0.1:$SIGNIN_PORT/ ;;
    esac
    printf 'export MSV_%s=%q\n' "$k" "$v"
  done
}

up() {
  if tmux has-session -t "$T" 2>/dev/null; then echo "$NAME already running; use doctor, or down first" >&2; exit 1; fi
  local chrome run
  chrome=$(chrome_bin)
  [[ -x $chrome ]] || { echo "no Chromium at $chrome: pnpm --filter @mindspace-hub/ui exec playwright install chromium" >&2; exit 1; }
  run="$EVIDENCE/$(date +%Y%m%d-%H%M%S)-$NAME"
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
BROWSER_WS_URL=ws://127.0.0.1:$BROWSER_PORT/
EOF
  # Google and Todoist connect against fake-upstream.ts: fake clients, and every upstream URL pointed at it.
  local p P
  for p in google todoist; do
    P=$(echo "$p" | tr a-z A-Z)
    cat >>"$STATE/env" <<EOF
MINDSPACE_${P}_CLIENT_ID=fake-$p-client
MINDSPACE_${P}_CLIENT_SECRET=fake-$p-secret
MINDSPACE_${P}_AUTHORIZE_URL=http://127.0.0.1:$UPSTREAM_PORT/$p/authorize
MINDSPACE_${P}_TOKEN_URL=http://127.0.0.1:$UPSTREAM_PORT/$p/token
MINDSPACE_${P}_BASE_URL=http://127.0.0.1:$UPSTREAM_PORT/$p
EOF
  done
  # Dev-only SSRF allowlist: ctx.fetch and instance addresses may reach the loopback fake upstream.
  # Production leaves it unset, and every private address is refused (apps/server/src/services/ssrf.ts).
  echo "MINDSPACE_SSRF_ALLOW=127.0.0.0/8,::1/128" >>"$STATE/env"
  # The dev-only test connectors: "Test site" (a session, at fake-cookie-site.ts) and "Test API key" (#24, at the fake upstream's /echo).
  echo "MINDSPACE_TEST_SITE=1" >>"$STATE/env"
  compose up -d --wait   # postgres, redis and the browser service (built on first use)
  (set -a; . "$STATE/env"; cd "$ROOT" && pnpm db:migrate) >"$run/migrate.log" 2>&1
  tmux new-session -d -s "$NAME" -n shell -c "$ROOT"
  # The API signs in with the host Chromium (the environment beats --env-file); cli keeps the browser service.
  window api "cd '$ROOT/apps/server' && BROWSER_WS_URL=ws://127.0.0.1:$SIGNIN_PORT/ node --env-file='$STATE/env' src/server.ts 2>&1 | tee '$run/api.log'"
  window fake-upstream "node '$SKILL/fake-upstream.ts' $UPSTREAM_PORT 2>&1 | tee '$run/fake-upstream.log'"
  window fake-cookie-site "node '$SKILL/fake-cookie-site.ts' $COOKIE_PORT 2>&1 | tee '$run/fake-cookie-site.log'"
  window signin-browser "cd '$ROOT/apps/server' && node -e \"import('playwright-core').then(({ chromium }) => chromium.launchServer({ host: '127.0.0.1', port: $SIGNIN_PORT, wsPath: '/' })).then((s) => console.log('sign-in browser on', s.wsEndpoint()))\" 2>&1 | tee '$run/signin-browser.log'"
  window worker "cd '$ROOT/apps/server' && node --env-file='$STATE/env' src/worker.ts 2>&1 | tee '$run/worker.log'"
  window web "cd '$ROOT/apps/web' && PORT=$API_PORT pnpm exec vite --host 127.0.0.1 --port $WEB_PORT --strictPort 2>&1 | tee '$run/web.log'"
  # Linux (CI and dev machines): Ubuntu's AppArmor blocks Chromium's user-namespace sandbox, so run unsandboxed as Playwright does. It only loads this instance's loopback pages.
  local nosandbox=; [[ $(uname) == Linux ]] && nosandbox=--no-sandbox
  window chrome "'$chrome' $nosandbox --headless=new --remote-debugging-port=$CDP_PORT --user-data-dir='$STATE/chrome' --window-size=1280,900 --no-first-run --no-default-browser-check about:blank 2>'$run/chrome.log'"
  wait_for api "http://127.0.0.1:$API_PORT/health"
  wait_for web "http://127.0.0.1:$WEB_PORT/"
  wait_for chromium "http://127.0.0.1:$CDP_PORT/json/version"
  wait_for fake-upstream "http://127.0.0.1:$UPSTREAM_PORT/health"
  wait_for fake-cookie-site "http://127.0.0.1:$COOKIE_PORT/login"
  wait_port signin-browser "$SIGNIN_PORT"
  echo "up: $NAME. api :$API_PORT, web :$WEB_PORT, chromium CDP :$CDP_PORT, postgres :$PG_PORT, redis :$REDIS_PORT, browser service :$BROWSER_PORT, fake upstream :$UPSTREAM_PORT, fake cookie site :$COOKIE_PORT, sign-in browser :$SIGNIN_PORT"
  echo "evidence: $run"
}

# Is the pid listening on $1 a descendant of one of our tmux panes?
owned() {
  local pid panes p
  pid=$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1) || true
  [[ -n $pid ]] || return 1
  panes=" $(tmux list-panes -s -t "$T" -F '#{pane_pid}' | tr '\n' ' ') "
  p=$pid
  while [[ -n $p && $p != 1 ]]; do [[ $panes == *" $p "* ]] && return 0; p=$(ps -o ppid= -p "$p" | tr -d ' '); done
  return 1
}

doctor() {
  local bad=0 c
  check() { if eval "$2" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1"; bad=1; fi; }
  check "tmux session $NAME" "tmux has-session -t '$T'"
  for c in postgres redis browser; do
    check "$c container healthy" "[[ \$(docker inspect -f '{{.State.Health.Status}}' \$(compose ps -q $c)) == healthy ]]"
  done
  check "api :$API_PORT owned by this instance" "owned $API_PORT"
  check "api /health is {ok:true}" "curl -fsS http://127.0.0.1:$API_PORT/health | grep -q '\"ok\":true'"
  check "web :$WEB_PORT owned by this instance" "owned $WEB_PORT"
  check "web serves Mindspace Hub" "curl -fsS http://127.0.0.1:$WEB_PORT/ | grep -q '<title>Mindspace Hub</title>'"
  check "web proxies /v1 to this api" "curl -fsS http://127.0.0.1:$WEB_PORT/v1/connectors | grep -q connectors"
  check "chromium CDP :$CDP_PORT owned by this instance" "owned $CDP_PORT"
  check "fake upstream :$UPSTREAM_PORT owned by this instance" "owned $UPSTREAM_PORT && curl -fsS http://127.0.0.1:$UPSTREAM_PORT/health"
  check "fake cookie site :$COOKIE_PORT owned by this instance" "owned $COOKIE_PORT && curl -fsS http://127.0.0.1:$COOKIE_PORT/login"
  check "sign-in browser :$SIGNIN_PORT owned by this instance" "owned $SIGNIN_PORT"
  # A window closes when its process exits (tmux's default remain-on-exit off), so the window existing means the worker is alive.
  check "worker running and listening" "tmux list-windows -t '$T' -F '#{window_name}' | grep -qx worker && grep -q 'worker listening' \"\$(run_dir)/worker.log\""
  local built; built=$(cat "$STATE/build" 2>/dev/null || echo none)
  if [[ $built == "$(build_id)" ]]; then echo "ok   app code unchanged since launch ($built)"
  else echo "warn app code changed since launch ($built -> $(build_id)); the api and worker don't reload: down, then up"; fi
  return $bad
}

# prod-up: the production images (deploy/compose.yaml, layered with compose.prod.yaml) as compose project <instance>-prod,
# beside a running instance, whose Chromium and evidence directory it shares. Caddy serves https://localhost:HTTPS_PORT with its
# own CA; the root goes to $STATE/prod-ca.crt. Its logs go to prod.log. Builds the images (cached after the first time).
prod_up() {
  local run; run=$(run_dir)
  # Its passwords are set once, when the Postgres volume is first made: a second prod-up would mismatch them.
  [[ ! -f $STATE/prod.env ]] || { echo "$PROJECT-prod already running; prod-down first" >&2; exit 1; }
  cat >"$STATE/prod.env" <<EOF
SITE_ADDRESS=localhost
CADDY_TLS=tls internal
SECRETS_KEY=$(openssl rand -base64 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
APP_DB_PASSWORD=$(openssl rand -hex 24)
TAG=verify
EOF
  prod_compose up -d --build --wait >"$run/prod-up.log" 2>&1 || { tail -20 "$run/prod-up.log"; echo "prod-up failed: $run/prod-up.log" >&2; return 1; }
  window prod-logs "HTTPS_PORT=$HTTPS_PORT PROD_UPSTREAM_PORT=$PROD_UPSTREAM_PORT SKILL='$SKILL' docker compose -p '$PROJECT-prod' -f '$ROOT/deploy/compose.yaml' -f '$SKILL/compose.prod.yaml' --env-file '$STATE/prod.env' logs -f --no-color >'$run/prod.log' 2>&1"
  local _; for _ in $(seq 1 30); do prod_compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$STATE/prod-ca.crt" 2>/dev/null && break; sleep 1; done
  curl -fsS --retry 10 --retry-all-errors --retry-delay 1 --cacert "$STATE/prod-ca.crt" "https://localhost:$HTTPS_PORT/health" >/dev/null || { echo "https://localhost:$HTTPS_PORT/health does not answer with Caddy's CA" >&2; return 1; }
  # On Linux the new containers' veths get their IPv6 link-local addresses about 1.5 s after they come up (DAD). Chromium
  # takes each as a network change and fails whatever is in flight with ERR_NETWORK_CHANGED, so a drive started now could
  # lose its sign-up (#61). Wait until no address is tentative. (Docker Desktop's interfaces are in its VM: nothing to wait for.)
  if [[ $(uname) == Linux ]] && command -v ip >/dev/null; then for _ in $(seq 1 50); do ip -6 addr show tentative | grep -q . || break; sleep 0.2; done; fi
  echo "prod-up: $PROJECT-prod. https://localhost:$HTTPS_PORT (CA $STATE/prod-ca.crt), fake upstream :$PROD_UPSTREAM_PORT"
}

prod_down() {
  [[ -f $STATE/prod.env ]] || return 0
  tmux kill-window -t "$T:prod-logs" 2>/dev/null || true
  prod_compose down -v --remove-orphans 2>/dev/null || true
  rm -f "$STATE/prod.env" "$STATE/prod-ca.crt"
  echo "prod-down: $PROJECT-prod"
}

down() {
  prod_down
  tmux kill-session -t "$T" 2>/dev/null || true
  BU_NAME=$NAME "${BROWSER_USE[@]}" --reload >/dev/null 2>&1 || true  # stops the named daemon only
  compose down -v --remove-orphans 2>/dev/null || true
  local run; run=$(cat "$STATE/run" 2>/dev/null || true)
  rm -rf "$STATE"; rmdir "$ROOT/.verify" 2>/dev/null || true
  echo "down: $NAME. evidence kept: ${run:-$EVIDENCE}"
}

# cli <name> <cmd...>: run a terminal command at the repo root with this instance's app env and
# the MSV_* variables exported. The transcript goes to cli-<name>.log, and the exit code to cli.tsv.
cli() {
  local name=$1 run code; shift
  run=$(run_dir)
  set +e
  (set -a; . "$STATE/env"; set +a; eval "$(env_vars)"; cd "$ROOT" && "$@") 2>&1 | tee "$run/cli-$name.log"
  code=${PIPESTATUS[0]}
  set -e
  printf '%s\t%s\t%s\n' "$name" "$code" "$*" >>"$run/cli.tsv"
  echo "exit $code -> $run/cli-$name.log"
  return "$code"
}

# bru [path]: run the Bruno collection (or one folder or request in it) against this instance.
# Each call writes bruno-<path>.json and .log, so separate runs don't overwrite each other.
bru() {
  local run tag; run=$(run_dir)
  tag=$(echo "${1:-all}" | tr '/.' '--' | sed 's/-bru$//; s/^-*//; s/-*$//')
  cd "$SKILL/bruno"
  # The collection signs up 11 times, against a budget of 10 a minute per IP, so tokens/02 waits out the window; a
  # drive's sign-up in the same minute only adds to that. Start every run with fresh rate-limit counters (this instance's Redis only).
  local project=$PROJECT${PROD:+-prod} target=(--env verify --env-var "baseUrl=http://127.0.0.1:$API_PORT" --env-var "upstream=http://127.0.0.1:$UPSTREAM_PORT")
  # --prod: https through Caddy, trusting only its CA (--cacert for requests, NODE_EXTRA_CA_CERTS for scripts' axios).
  [[ $PROD ]] && { tag=prod-${tag:-all}; target=(--env production --cacert "$STATE/prod-ca.crt" --env-var "baseUrl=https://localhost:$HTTPS_PORT" --env-var "upstream=http://127.0.0.1:$PROD_UPSTREAM_PORT"); }
  docker exec "$project-redis-1" sh -c "redis-cli --scan --pattern 'ratelimit:*' | xargs -r redis-cli del" >/dev/null
  # developer sandbox: bruno/connections seeds rows as the owner role through docker exec (child_process).
  # --disable-cookies: requests send their cookies by hand, as a browser would; the jar would add stale ones.
  NODE_EXTRA_CA_CERTS=${PROD:+$STATE/prod-ca.crt} "${BRU[@]}" run "${1:-.}" -r --sandbox developer --disable-cookies "${target[@]}" --env-var "pgContainer=$project-postgres-1" --env-var "redisContainer=$project-redis-1" --env-var "cookieSite=http://127.0.0.1:$COOKIE_PORT" \
    --reporter-json "$run/bruno-${tag:-all}.json" --reporter-junit "$run/bruno-${tag:-all}.xml" 2>&1 | grep -v -e 'Progress: ' -e '^Packages: ' | tee "$run/bruno-${tag:-all}.log"
  return "${PIPESTATUS[0]}"
}

# browse: Python on stdin, run by browser-use against this instance's own Chromium (never your Chrome).
browse() {
  local run; run=$(run_dir)
  eval "$(env_vars)"
  MSV_EVIDENCE="$run" BU_NAME=$NAME BU_CDP_URL="$MSV_CDP" BH_TAB_MARKER=0 BROWSER_USE_NO_UPDATE_CHECK=1 \
    "${BROWSER_USE[@]}" < <(cat "$SKILL/browse_helpers.py" -)
}

# drive <feature> | --all: run features/drives/<feature>.py (or every drive) through browse.
# Each transcript goes to drive-<feature>.log. --all runs them all and fails if any failed.
drive() {
  local run f name bad=0 files; run=$(run_dir)
  if [[ ${1:-} == --all ]]; then files=("$SKILL"/features/drives/*.py)
  else files=("$SKILL/features/drives/${1:?usage: drive <feature> | --all}.py"); fi
  for f in "${files[@]}"; do
    [[ -f $f ]] || { echo "no drive $f" >&2; return 5; }
    name=$(basename "$f" .py)
    echo "== drive $name"
    if ! browse <"$f" 2>&1 | tee "$run/drive-${PROD:+prod-}$name.log"; then echo "FAIL drive $name -> $run/drive-${PROD:+prod-}$name.log"; bad=1; fi
  done
  return $bad
}

cmd=${1:-}; shift || true
if [[ ${1:-} == --prod ]]; then
  [[ $cmd =~ ^(bru|browse|drive|env)$ ]] || { echo "--prod works with bru, browse, drive and env only" >&2; exit 2; }
  shift; PROD=1
  [[ -f $STATE/prod.env ]] || { echo "no containerised stack for $NAME: run '$0 prod-up' first" >&2; exit 1; }
fi
set -- "$cmd" "$@"
case ${1:-} in
  up | doctor | down | bru | browse | drive) cmd=$1; shift; "$cmd" "$@" ;;
  prod-up) run_dir >/dev/null; prod_up ;;
  prod-down) prod_down ;;
  cli) shift; cli "$@" ;;
  env) run_dir >/dev/null; env_vars ;;
  run-dir) run_dir ;;
  *) sed -n '2,3p' "$0"; exit 2 ;;
esac

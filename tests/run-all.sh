#!/bin/sh
# Runs every DuoCall end-to-end test. Usage: tests/run-all.sh [name-filter]
# Needs: Node 18+, `npm install` in client/, Playwright with Chromium (see tests/README.md).
# On Linux without a screen it uses xvfb-run for the app tests.
cd "$(dirname "$0")" || exit 1
mkdir -p out
PAGE_PORT=${PAGE_PORT:-18091}
SIGNAL_PORT=${SIGNAL_PORT:-18090}
export DUOCALL_PAGE="http://localhost:$PAGE_PORT/index.html"
export DUOCALL_SIGNAL="localhost:$SIGNAL_PORT"

node serve.js "$PAGE_PORT" > out/serve.log 2>&1 &
SERVE=$!
PORT=$SIGNAL_PORT node ../server/server.js > out/signal.log 2>&1 &
SIGNAL=$!
trap 'kill $SERVE $SIGNAL 2>/dev/null' EXIT INT TERM
sleep 1

# app tests need a screen: on Linux without one, use a virtual 1080p screen
run() {
  if [ "$(uname)" = "Linux" ] && [ -z "$DISPLAY" ]; then xvfb-run -a -s "-screen 0 1920x1080x24" "$@"; else "$@"; fi
}

passed=0; failed=0; failures=""
for t in *.test.js; do
  case "$t" in *"$1"*) ;; *) continue ;; esac
  name=${t%.test.js}
  printf '%-28s ' "$name"
  start=$(date +%s)
  if run node "$t" > "out/$name.log" 2>&1; then
    passed=$((passed + 1)); echo "ok   ($(( $(date +%s) - start )) s)"
  else
    failed=$((failed + 1)); failures="$failures $name"; echo "FAIL ($(( $(date +%s) - start )) s) — see tests/out/$name.log"
  fi
done
echo
echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ] || { echo "failed:$failures"; exit 1; }

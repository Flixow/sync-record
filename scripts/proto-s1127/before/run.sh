#!/usr/bin/env bash
# Produces the "before" screenshots of the current production call screen (S-1127).
# Run from the worktree root. Needs: a clean export of origin/feat/syncrecord-v1 in $S1127_SRC, built with `npm run build`
# (git archive origin/feat/syncrecord-v1 | tar -x -C "$S1127_SRC"; ln -s "$PWD/node_modules" "$S1127_SRC/node_modules";
#  (cd "$S1127_SRC" && bash scripts/fetch-livekit-server.sh && npm run build)).
set -uo pipefail
export S1127_SRC="${S1127_SRC:-$TMPDIR/s1127-before-src}"
export S1127_OUT="${S1127_OUT:-/home/daniel/synccrew/tasks/S-1127-call-redesign-proto/artifacts}"
export E2E_PORT="${E2E_PORT:-18761}" LIVEKIT_E2E_PORT="${LIVEKIT_E2E_PORT:-17891}"
export E2E_DATA_DIR="${E2E_DATA_DIR:-$TMPDIR/s1127-before-data}"
mkdir -p "$S1127_OUT"
cleanup() { synccrew service remove chrome-before >/dev/null 2>&1 || true; }
trap cleanup EXIT
synccrew service start --name chrome-before --port cdp -- sh -c 'exec env -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR google-chrome --headless=new --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --autoplay-policy=no-user-gesture-required --remote-debugging-port=$SYNCCREW_SERVICE_PORT_CDP --user-data-dir=$SYNCCREW_SERVICE_DIR/profile about:blank' || exit 1
PORT="$(synccrew service status chrome-before | sed -n 's/^ *port cdp \([0-9][0-9]*\).*/\1/p' | head -1)"
echo "cdp port: $PORT"
for _ in $(seq 1 40); do curl -sf "http://127.0.0.1:$PORT/json/version" >/dev/null && break; sleep 0.5; done
export E2E_CDP_URL="http://127.0.0.1:$PORT"
npx playwright test -c scripts/proto-s1127/before/playwright.config.ts --workers=1

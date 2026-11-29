#!/usr/bin/env bash
# proof.sh against the real livekit-server binary on loopback (the parts that work without TLS, DNS or a public IP):
# signalling health, token validation, the signalling join, ICE/TCP, TURN/UDP. A wrong key pair must be caught.
# With CDP_URL set (a Chrome with a debugging port) it also joins with real media in headless Chrome over UDP.
# Skips (exit 0, says so) when the binary cannot be fetched; part of npm run test:deploy.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lk="$(cd "$here/.." && pwd)"
repo="$(cd "$lk/../.." && pwd)"

bin="${LIVEKIT_E2E_BIN:-}"
if [ -z "$bin" ]; then bin="$(bash "$repo/scripts/fetch-livekit-server.sh" 2> /dev/null)" || bin=""; fi
if [ -z "$bin" ] || [ ! -x "$bin" ]; then
  echo "  skip: no livekit-server binary (set LIVEKIT_E2E_BIN or allow scripts/fetch-livekit-server.sh to download it)"
  exit 0
fi

work="$(mktemp -d)"
server_pid=""
# shellcheck disable=SC2329 # invoked through the trap
cleanup() {
  if [ -n "$server_pid" ]; then kill "$server_pid" 2> /dev/null; wait "$server_pid" 2> /dev/null; fi
  rm -r "$work"
}
trap cleanup EXIT

free_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
http="$(free_port)"
tcp="$(free_port)"
turn="$(free_port)"
udp="$(free_port)"
key="loopbackkey$$"
secret="loopback-secret-0123456789-0123456789-$$"
cat > "$work/livekit.yaml" << YAML
port: $http
bind_addresses: [127.0.0.1]
rtc:
  tcp_port: $tcp
  udp_port: $udp
  use_external_ip: false
  node_ip: 127.0.0.1
  enable_loopback_candidate: true
turn:
  enabled: true
  domain: turn.localhost
  udp_port: $turn
  bind_addresses: [127.0.0.1]
  relay_range_start: 30500
  relay_range_end: 30550
YAML
LIVEKIT_KEYS="$key: $secret" "$bin" --config "$work/livekit.yaml" > "$work/server.log" 2>&1 &
server_pid=$!
for _ in $(seq 1 40); do
  [ "$(curl -fsS --max-time 1 "http://127.0.0.1:$http/" 2> /dev/null || true)" = "OK" ] && break
  sleep 0.25
done

args=(--plain --rtc-host localhost --turn-host localhost --connect-ip 127.0.0.1 --https-port "$http" --tcp-port "$tcp" --udp-port "$udp" --turn-udp-port "$turn")
[ -z "${CDP_URL:-}" ] || args+=(--browser udp)
out="$(LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="$secret" bash "$lk/proof.sh" "${args[@]}" 2> /dev/null)"
rc=$?
awk '{print "    " $0}' <<< "$out"
status=0
if [ "$rc" != 0 ] || ! grep -q 'VERDICT: PASS' <<< "$out"; then echo "  expected VERDICT: PASS against the local server (exit $rc)"; status=1; fi
for row in "signalling health" "token validation" "signalling join" "ice/tcp" "turn/udp"; do
  grep -qE "^PASS +$row" <<< "$out" || { echo "  missing PASS row: $row"; status=1; }
done

out="$(LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="not-the-servers-secret-0123456789-0123456789" bash "$lk/proof.sh" "${args[@]}" 2> /dev/null)"
rc=$?
if [ "$rc" != 1 ] || ! grep -qE '^FAIL +token validation' <<< "$out"; then echo "  a wrong secret must fail token validation (exit $rc)"; status=1; fi
if grep -q 'not-the-servers-secret' <<< "$out"; then echo "  the secret leaked into the output"; status=1; fi
exit "$status"

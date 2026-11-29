#!/usr/bin/env bash
# proof.sh against the real livekit-server binary on loopback, with the SHIPPED livekit.yaml.tmpl: it is rendered with the production
# shape (own TURN/TLS listener with a certificate file, as in the native topology) and only what a laptop forces is overridden: ports,
# loopback candidates, a self-signed certificate for turn.localhost. What it proves: the template's keys are ones this LiveKit version
# understands (TURN/TLS only comes up when tls_port, cert_file and key_file are right), signalling health, token validation, the
# signalling join, ICE/TCP, TURN/UDP and TURN/TLS on its own port. A wrong key pair must be caught.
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
tls="$(free_port)"
udp="$(free_port)"
prom="$(free_port)"
key="loopbackkey$$"
secret="loopback-secret-0123456789-0123456789-$$"

mkdir -p "$work/etc/tls/turn"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/etc/tls/turn/privkey.pem" -out "$work/etc/tls/turn/fullchain.pem" -days 2 \
  -subj "/CN=turn.localhost" -addext "subjectAltName=DNS:turn.localhost" 2> /dev/null || { echo "  need openssl to make a certificate"; exit 1; }

# render the template the way install.sh does (no PROXY protocol block in the primary topology)
content="$(cat "$lk/livekit.yaml.tmpl")"
content="${content//$'${TURN_PROXY_BLOCK}\n'/}"
for pair in "TURN_HOST=turn.localhost" "PUBLIC_IP=127.0.0.1" "LIVEKIT_CONF_DIR=$work/etc" "LIVEKIT_CONFIG=$work/livekit.yaml"; do
  content="${content//\$\{${pair%%=*}\}/${pair#*=}}"
done
printf '%s\n' "$content" > "$work/livekit.yaml"
if grep -Eq '\$\{[A-Z_]+\}' "$work/livekit.yaml"; then echo "  unreplaced placeholder in the rendered livekit.yaml"; exit 1; fi
sed -i \
  -e "s/^port: 7880/port: $http/" -e "s/tcp_port: 7881/tcp_port: $tcp/" -e "s/udp_port: 7882/udp_port: $udp/" \
  -e "s/udp_port: 3478/udp_port: $turn/" -e "s/tls_port: 5349/tls_port: $tls/" -e "s/port: 6789/port: $prom/" \
  -e "s/relay_range_start: 30000/relay_range_start: 30500/" -e "s/relay_range_end: 30199/relay_range_end: 30550/" \
  -e 's/use_external_ip: true/use_external_ip: false\n  node_ip: 127.0.0.1\n  enable_loopback_candidate: true/' "$work/livekit.yaml"

LIVEKIT_KEYS="$key: $secret" "$bin" --config "$work/livekit.yaml" > "$work/server.log" 2>&1 &
server_pid=$!
for _ in $(seq 1 40); do
  [ "$(curl -fsS --max-time 1 "http://127.0.0.1:$http/" 2> /dev/null || true)" = "OK" ] && break
  sleep 0.25
done

args=(--plain --rtc-host localhost --turn-host turn.localhost --connect-ip 127.0.0.1 --https-port "$http" --tcp-port "$tcp" --udp-port "$udp"
  --turn-udp-port "$turn" --turn-tls-port "$tls" --cacert "$work/etc/tls/turn/fullchain.pem" --min-days 0)
[ -z "${CDP_URL:-}" ] || args+=(--browser udp)
out="$(LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="$secret" bash "$lk/proof.sh" "${args[@]}" 2> /dev/null)"
rc=$?
awk '{print "    " $0}' <<< "$out"
status=0
if [ "$rc" != 0 ] || ! grep -q 'VERDICT: PASS' <<< "$out"; then echo "  expected VERDICT: PASS against the local server (exit $rc)"; status=1; fi
for row in "signalling health" "token validation" "signalling join" "tls turn.localhost" "turn/tls $tls" "ice/tcp" "turn/udp"; do
  grep -qE "^PASS +$row" <<< "$out" || { echo "  missing PASS row: $row"; status=1; }
done
# LiveKit tells browsers turns:<turn host>:443 whatever tls_port is: the proof reports it, so this expectation pins the fact down.
if ! grep -q 'advertised TURN:.*turns:turn.localhost:443' <<< "$out"; then echo "  the join did not report turns:turn.localhost:443 as advertised (LiveKit behaviour changed?)"; status=1; fi

out="$(LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="not-the-servers-secret-0123456789-0123456789" bash "$lk/proof.sh" "${args[@]}" 2> /dev/null)"
rc=$?
if [ "$rc" != 1 ] || ! grep -qE '^FAIL +token validation' <<< "$out"; then echo "  a wrong secret must fail token validation (exit $rc)"; status=1; fi
if grep -q 'not-the-servers-secret' <<< "$out"; then echo "  the secret leaked into the output"; status=1; fi
exit "$status"

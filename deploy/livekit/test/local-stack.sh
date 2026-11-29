#!/usr/bin/env bash
# The shipped templates, for real, on this machine (loopback only): livekit-server binary + the pinned Caddy layer-4 image
# (host network, bound to 127.0.0.1:443) + proof.sh against them. It renders livekit.yaml.tmpl and caddy.json.tmpl with
# PUBLIC_IP=127.0.0.1 and the hostnames rtc.localhost / turn.rtc.localhost, then changes only what a laptop forces:
# ports other than 443 (so nothing already listening collides), Caddy's own local CA instead of ACME, loopback ICE
# candidates and permission for the TURN relay to reach a loopback peer. It proves that wss and TURN/TLS really share 443
# by SNI, that the PROXY v2 hand-over to TURN works and, with a browser, that audio flows over TURN/TLS alone.
#
#   bash deploy/livekit/test/local-stack.sh                                  # everything except real media in a browser
#   CHROME=/path/to/chrome-wrapper bash deploy/livekit/test/local-stack.sh --browser udp,relay-tls
#       (that Chrome must trust Caddy's local CA, e.g. a wrapper script adding --ignore-certificate-errors; or set CDP_URL)
#
# Needs docker (pulls livekit/caddyl4 by digest) and a livekit-server binary (LIVEKIT_E2E_BIN, or scripts/fetch-livekit-server.sh).
# Extra arguments go to proof.sh. Not part of npm run test:deploy: it binds 127.0.0.1:443 and needs Docker.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lk="$(cd "$here/.." && pwd)"
repo="$(cd "$lk/../.." && pwd)"
bin="${LIVEKIT_E2E_BIN:-$(bash "$repo/scripts/fetch-livekit-server.sh")}"
image="$(sed -n 's|^ *image: \(livekit/caddyl4@sha256:[0-9a-f]*\).*|\1|p' "$lk/docker-compose.yml")"
[ -n "$image" ] && [ -x "$bin" ] || { echo "local-stack: need the caddyl4 image reference from docker-compose.yml and a livekit-server binary" >&2; exit 2; }

work="$(mktemp -d)"
name="lk-local-stack-$$"
server_pid=""
mem=(--memory 256m --memory-swap 256m --oom-score-adj=800)
cleanup() {
  [ -z "$server_pid" ] || { kill "$server_pid" 2> /dev/null; wait "$server_pid" 2> /dev/null; }
  docker stop "$name" > /dev/null 2>&1
  # Caddy runs as root and owns its data directory: hand it back so the temp dir can be removed.
  docker run --rm "${mem[@]/256m/64m}" -v "$work/data:/data" alpine chown -R "$(id -u):$(id -g)" /data > /dev/null 2>&1
  rm -r "$work"
}
trap cleanup EXIT
mkdir -p "$work/data"

render() { # template out
  local content var
  content="$(cat "$1")"
  for var in RTC_HOST TURN_HOST PUBLIC_IP ACME_EMAIL ACME_CA; do content="${content//\$\{$var\}/${!var}}"; done
  printf '%s\n' "$content" > "$2"
}
export RTC_HOST=rtc.localhost TURN_HOST=turn.rtc.localhost PUBLIC_IP=127.0.0.1 ACME_EMAIL=local@example.test ACME_CA=https://acme.invalid/directory
render "$lk/livekit.yaml.tmpl" "$work/livekit.yaml"
render "$lk/caddy.json.tmpl" "$work/caddy.json"

sed -i \
  -e 's/^port: 7880/port: 17880/' -e 's/tcp_port: 7881/tcp_port: 17881/' -e 's/udp_port: 7882/udp_port: 17882/' \
  -e 's/udp_port: 3478/udp_port: 13478/' -e 's/tls_port: 5349/tls_port: 15349/' -e 's/port: 6789/port: 16789/' \
  -e 's/use_external_ip: true/use_external_ip: false\n  node_ip: 127.0.0.1\n  enable_loopback_candidate: true/' \
  -e 's/  external_tls: true/  external_tls: true\n  allow_restricted_peer_cidrs: ["127.0.0.0\/8"]/' "$work/livekit.yaml"
jq '.apps.tls.automation.policies[0].issuers = [{"module": "internal"}] | (.. | strings) |= (sub("127.0.0.1:7880"; "127.0.0.1:17880") | sub("127.0.0.1:5349"; "127.0.0.1:15349"))' "$work/caddy.json" > "$work/caddy.local.json"

key="localstackkey"
secret="local-stack-secret-0123456789-0123456789"
LIVEKIT_KEYS="$key: $secret" "$bin" --config "$work/livekit.yaml" > "$work/livekit.log" 2>&1 &
server_pid=$!
docker run --rm --name "$name" --network host "${mem[@]}" -v "$work/caddy.local.json:/etc/caddy.json:ro" -v "$work/data:/data" "$image" run --config /etc/caddy.json > "$work/caddy.log" 2>&1 &

for _ in $(seq 1 40); do
  if docker exec "$name" test -s /data/pki/authorities/local/root.crt 2> /dev/null && grep -q 'serving initial configuration' "$work/caddy.log"; then break; fi
  sleep 0.5
done
docker exec "$name" cat /data/pki/authorities/local/root.crt > "$work/root.crt"
sleep 3 # both certificates are issued right after start

LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="$secret" bash "$lk/proof.sh" \
  --rtc-host rtc.localhost --turn-host turn.rtc.localhost --connect-ip 127.0.0.1 --https-port 443 \
  --tcp-port 17881 --udp-port 17882 --turn-udp-port 13478 --cacert "$work/root.crt" --min-days 0 "$@"

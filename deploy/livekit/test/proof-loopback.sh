#!/usr/bin/env bash
# proof.sh against the real livekit-server binary on loopback, with the SHIPPED livekit.yaml.tmpl: it is rendered with the production
# shape (own TURN/TLS listener with a certificate file) and only what a laptop forces is overridden: ports, loopback candidates, a
# self-signed certificate. What it proves: the template's keys are ones this LiveKit version understands (TURN/TLS only comes up when
# tls_port, cert_file and key_file are right), signalling health, token validation, the signalling join, ICE/TCP, TURN/UDP and TURN/TLS
# on its own port. A wrong key pair must be caught.
#
# Three configs, one server each:
#   default  the primary topology: TURN/TLS bound to the public address (here 127.0.0.1), own turn host and certificate.
#   split    the existing stream split mode: TURN domain = the RTC host, the hook's certificate paths, NO TURN bind restriction. The
#            TLS port must accept a handshake on 127.0.0.1 (the upstream of the host's nginx stream), checked the way root-steps.sh does.
#   bound    negative control: the same TURN/TLS listener bound to another address (127.0.0.2), as a PUBLIC_IP-only bind is on the host:
#            127.0.0.1 must refuse it. This is why the split mode renders no bind_addresses for TURN.
# With CDP_URL set (a Chrome with a debugging port) the default case also joins with real media in headless Chrome over UDP.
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
stop_server() {
  if [ -n "$server_pid" ]; then kill "$server_pid" 2> /dev/null; wait "$server_pid" 2> /dev/null; server_pid=""; fi
}
# shellcheck disable=SC2329 # invoked through the trap
cleanup() {
  stop_server
  rm -r "$work"
}
trap cleanup EXIT

free_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
key="loopbackkey$$"
secret="loopback-secret-0123456789-0123456789-$$"
status=0
bad() { echo "  $*"; status=1; }

mkdir -p "$work/etc/tls/turn"
# default: the certificate of turn.localhost where the turn deploy hook puts it; split: the one pair of localhost where the host's hook puts it
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/etc/tls/turn/privkey.pem" -out "$work/etc/tls/turn/fullchain.pem" -days 2 \
  -subj "/CN=turn.localhost" -addext "subjectAltName=DNS:turn.localhost" 2> /dev/null || { echo "  need openssl to make a certificate"; exit 1; }
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/etc/tls/privkey.pem" -out "$work/etc/tls/fullchain.pem" -days 2 \
  -subj "/CN=rtc.localhost" -addext "subjectAltName=DNS:rtc.localhost" 2> /dev/null || { echo "  need openssl to make a certificate"; exit 1; }

# render the template the way install.sh does (no PROXY protocol block in either topology)
render() { # mode(default|split) -> $work/livekit.yaml
  local mode="$1" content pair turn_host cert key bind=""
  content="$(cat "$lk/livekit.yaml.tmpl")"
  if [ "$mode" = split ]; then
    turn_host=rtc.localhost cert="$work/etc/tls/fullchain.pem" key="$work/etc/tls/privkey.pem"
  else
    turn_host=turn.localhost cert="$work/etc/tls/turn/fullchain.pem" key="$work/etc/tls/turn/privkey.pem"
    bind="  bind_addresses:
    - 127.0.0.1"
  fi
  content="${content//$'${TURN_PROXY_BLOCK}\n'/}"
  if [ -z "$bind" ]; then content="${content//$'${TURN_BIND_BLOCK}\n'/}"; else content="${content//\$\{TURN_BIND_BLOCK\}/$bind}"; fi
  for pair in "TURN_HOST=$turn_host" "PUBLIC_IP=127.0.0.1" "TURN_CERT_FILE=$cert" "TURN_KEY_FILE=$key" "LIVEKIT_CONF_DIR=$work/etc" "LIVEKIT_CONFIG=$work/livekit.yaml"; do
    content="${content//\$\{${pair%%=*}\}/${pair#*=}}"
  done
  printf '%s\n' "$content" > "$work/livekit.yaml"
  if grep -Eq '\$\{[A-Z_]+\}' "$work/livekit.yaml"; then echo "  unreplaced placeholder in the rendered livekit.yaml"; exit 1; fi
}
# what a laptop forces: free ports, loopback candidates
laptop() { # http tcp turn tls udp prom
  sed -i \
    -e "s/^port: 7880/port: $1/" -e "s/tcp_port: 7881/tcp_port: $2/" -e "s/udp_port: 7882/udp_port: $5/" \
    -e "s/udp_port: 3478/udp_port: $3/" -e "s/tls_port: 5349/tls_port: $4/" -e "s/port: 6789/port: $6/" \
    -e "s/relay_range_start: 30000/relay_range_start: 30500/" -e "s/relay_range_end: 30199/relay_range_end: 30550/" \
    -e 's/use_external_ip: true/use_external_ip: false\n  node_ip: 127.0.0.1\n  enable_loopback_candidate: true/' "$work/livekit.yaml"
}
start_server() { # http
  LIVEKIT_KEYS="$key: $secret" "$bin" --config "$work/livekit.yaml" > "$work/server.log" 2>&1 &
  server_pid=$!
  for _ in $(seq 1 40); do
    [ "$(curl -fsS --max-time 1 "http://127.0.0.1:$1/" 2> /dev/null || true)" = "OK" ] && break
    sleep 0.25
  done
}
# the handshake root-steps.sh (step check, health of step livekit) does against 127.0.0.1:5349
handshake() { # port servername
  local out
  out="$(timeout 5 openssl s_client -connect "127.0.0.1:$1" -servername "$2" < /dev/null 2>&1 || true)"
  grep -q 'BEGIN CERTIFICATE' <<< "$out"
}
want_rows() { # output rows...
  local out="$1" row
  shift
  for row in "$@"; do
    grep -qE "^PASS +$row" <<< "$out" || bad "missing PASS row: $row"
  done
}

# ----------------------------------------------------------------------------------------------------------- default
http="$(free_port)"; tcp="$(free_port)"; turn="$(free_port)"; tls="$(free_port)"; udp="$(free_port)"; prom="$(free_port)"
render default
laptop "$http" "$tcp" "$turn" "$tls" "$udp" "$prom"
start_server "$http"

args=(--plain --rtc-host localhost --turn-host turn.localhost --connect-ip 127.0.0.1 --https-port "$http" --tcp-port "$tcp" --udp-port "$udp"
  --turn-udp-port "$turn" --turn-tls-port "$tls" --cacert "$work/etc/tls/turn/fullchain.pem" --min-days 0)
[ -z "${CDP_URL:-}" ] || args+=(--browser udp)
out="$(LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="$secret" bash "$lk/proof.sh" "${args[@]}" 2> /dev/null)"
rc=$?
echo "  default topology"
awk '{print "    " $0}' <<< "$out"
if [ "$rc" != 0 ] || ! grep -q 'VERDICT: PASS' <<< "$out"; then bad "expected VERDICT: PASS against the local server (exit $rc)"; fi
want_rows "$out" "signalling health" "token validation" "signalling join" "tls turn.localhost" "turn/tls $tls" "ice/tcp" "turn/udp"
# LiveKit tells browsers turns:<turn host>:443 whatever tls_port is: the proof reports it, so this expectation pins the fact down.
if ! grep -q 'advertised TURN:.*turns:turn.localhost:443' <<< "$out"; then bad "the join did not report turns:turn.localhost:443 as advertised (LiveKit behaviour changed?)"; fi

out="$(LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="not-the-servers-secret-0123456789-0123456789" bash "$lk/proof.sh" "${args[@]}" 2> /dev/null)"
rc=$?
if [ "$rc" != 1 ] || ! grep -qE '^FAIL +token validation' <<< "$out"; then bad "a wrong secret must fail token validation (exit $rc)"; fi
if grep -q 'not-the-servers-secret' <<< "$out"; then bad "the secret leaked into the output"; fi
stop_server

# --------------------------------------------------------------------------------------------------------------- split
http="$(free_port)"; tcp="$(free_port)"; turn="$(free_port)"; tls="$(free_port)"; udp="$(free_port)"; prom="$(free_port)"
render split
laptop "$http" "$tcp" "$turn" "$tls" "$udp" "$prom"
if sed -n '/^turn:/,/^[a-z]/p' "$work/livekit.yaml" | grep -v '^ *#' | grep -q 'bind_addresses'; then bad "split mode: the TURN section must not restrict the bind address"; fi
start_server "$http"
if handshake "$tls" rtc.localhost; then echo "  split mode: 127.0.0.1:tls completes a TLS handshake (the upstream of the host's stream split)"; else bad "split mode: no TLS handshake on 127.0.0.1:$tls"; fi
sargs=(--plain --split --rtc-host rtc.localhost --connect-ip 127.0.0.1 --https-port "$http" --tcp-port "$tcp" --udp-port "$udp"
  --turn-udp-port "$turn" --turn-tls-port "$tls" --cacert "$work/etc/tls/fullchain.pem" --min-days 0)
out="$(LIVEKIT_API_KEY="$key" LIVEKIT_API_SECRET="$secret" bash "$lk/proof.sh" "${sargs[@]}" 2> /dev/null)"
rc=$?
echo "  existing stream split mode"
awk '{print "    " $0}' <<< "$out"
if [ "$rc" != 0 ] || ! grep -q 'VERDICT: PASS' <<< "$out"; then bad "split mode: expected VERDICT: PASS (exit $rc)"; fi
want_rows "$out" "signalling health" "token validation" "signalling join" "tls rtc.localhost" "turn/tls $tls \(via the stream split\)" "ice/tcp" "turn/udp"
# the TURN domain is the RTC host: this is what browsers get, on 443
if ! grep -q 'advertised TURN:.*turns:rtc.localhost:443' <<< "$out"; then bad "split mode: the join did not report turns:<rtc host>:443 as advertised"; fi
stop_server

# ------------------------------------------------------------------------------------------------------------- bound
http="$(free_port)"; tcp="$(free_port)"; turn="$(free_port)"; tls="$(free_port)"; udp="$(free_port)"; prom="$(free_port)"
render default
laptop "$http" "$tcp" "$turn" "$tls" "$udp" "$prom"
sed -i 's/^    - 127\.0\.0\.1$/    - 127.0.0.2/' "$work/livekit.yaml"
if ! grep -q '^    - 127\.0\.0\.2$' "$work/livekit.yaml"; then bad "bound control: the TURN bind address was not rewritten"; fi
start_server "$http"
if node "$lk/proof/probe.mjs" stun-tls 127.0.0.2 "$tls" turn.localhost "$work/etc/tls/turn/fullchain.pem" > /dev/null 2>&1; then
  echo "  bound control: TURN/TLS answers on its bind address 127.0.0.2"
else
  bad "bound control: TURN/TLS does not answer on its own bind address 127.0.0.2 (the control proves nothing)"
fi
if handshake "$tls" turn.localhost; then
  bad "bound control: TURN/TLS bound to 127.0.0.2 still accepts 127.0.0.1: the split mode would not need an unrestricted bind"
else
  echo "  bound control: 127.0.0.1 refuses a TURN/TLS listener bound to another address (what a PUBLIC_IP-only bind does to the stream upstream)"
fi
stop_server
exit "$status"

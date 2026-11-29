#!/usr/bin/env bash
# Real-network proof of the LiveKit server (case S-0812, O3). Read-only, changes nothing, runs from ANY machine with
# bash, curl, openssl and node (>= 22); the browser rows also need `npm ci` in this repository and Chrome. Works against the
# native livekit.service + nginx topology and against the docker alternative alike: it only looks from outside.
#
#   LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=... bash deploy/livekit/proof.sh [options]
#
# Options (defaults are the production names):
#   --rtc-host H        signalling host (rtc.syncgrowth.pl)        --turn-host H   TURN/TLS host (turn.rtc.syncgrowth.pl)
#   --expect-ip IP      DNS must resolve both hosts to this IP     --connect-ip IP connect here instead of resolving (local tests)
#   --https-port N 443  --tcp-port N 7881  --udp-port N 7882  --turn-udp-port N 3478  --turn-tls-port N 5349 (443 with the optional split)
#   --cacert FILE       trust this CA only (a private CA in local tests)    --plain  signalling without TLS (local binary, ws://)
#   --min-days N        certificates must have at least N days left (default 20; certbot renews at 30)
#   --browser LIST      comma list of udp,relay-tls: real media in headless Chrome (CDP_URL, --chrome or CHROME is used);
#                       relay-tls needs TURN/TLS served on 443 (optional split), because LiveKit tells browsers turns:<turn host>:443
#   --chrome PATH       Chrome for --browser when CDP_URL is not set (default: google-chrome)
#   --split             the host already has an nginx stream split on 443 (existing stream split mode of install.sh): TURN/TLS is expected
#                       on 443 (the advertised port), on the RTC host's own name and certificate (--turn-host defaults to --rtc-host,
#                       --turn-tls-port to --https-port); 5349 is only the internal upstream and is not required from outside
#
# The key pair comes from the environment only and is never printed. Run it from the network you want to prove: a home
# network and a restrictive one (UDP blocked; relay-tls there once 443 is split).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
probe="$here/proof/probe.mjs"
rtc_host="rtc.syncgrowth.pl"
turn_host="turn.rtc.syncgrowth.pl"
expect_ip=""
connect_ip=""
https_port=443
tcp_port=7881
udp_port=7882
turn_udp_port=3478
turn_tls_port=5349
cacert=""
plain=0
browser_modes=""
chrome="${CHROME:-google-chrome}"
min_days=20
split=0
turn_host_set=0
turn_tls_port_set=0

usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  flag="$1"
  case "$flag" in
    --plain) plain=1 ;;
    --split) split=1 ;;
    -h | --help) usage; exit 0 ;;
    --rtc-host | --turn-host | --expect-ip | --connect-ip | --https-port | --tcp-port | --udp-port | --turn-udp-port | --turn-tls-port | --cacert | --browser | --chrome | --min-days)
      [ $# -ge 2 ] || { echo "proof.sh: $flag needs a value" >&2; exit 2; }
      shift
      case "$flag" in
        --rtc-host) rtc_host="$1" ;; --turn-host) turn_host="$1"; turn_host_set=1 ;; --expect-ip) expect_ip="$1" ;; --connect-ip) connect_ip="$1" ;;
        --https-port) https_port="$1" ;; --tcp-port) tcp_port="$1" ;; --udp-port) udp_port="$1" ;; --turn-udp-port) turn_udp_port="$1" ;; --turn-tls-port) turn_tls_port="$1"; turn_tls_port_set=1 ;;
        --cacert) cacert="$1" ;; --browser) browser_modes="$1" ;; --chrome) chrome="$1" ;; --min-days) min_days="$1" ;;
      esac
      ;;
    *) echo "proof.sh: unknown argument: $flag" >&2; usage >&2; exit 2 ;;
  esac
  shift
done
if [ "$split" = 1 ]; then
  [ "$turn_host_set" = 1 ] || turn_host="$rtc_host"
  [ "$turn_tls_port_set" = 1 ] || turn_tls_port="$https_port"
fi
for n in "$https_port" "$tcp_port" "$udp_port" "$turn_udp_port" "$turn_tls_port" "$min_days"; do
  [[ "$n" =~ ^[0-9]{1,5}$ ]] || { echo "proof.sh: ports and --min-days must be numbers" >&2; exit 2; }
done
for tool in curl openssl node; do
  command -v "$tool" > /dev/null 2>&1 || { echo "proof.sh: $tool is required" >&2; exit 2; }
done

declare -a names=() statuses=() details=()
fails=0
incomplete=0
row() { # STATUS NAME DETAIL
  statuses+=("$1")
  names+=("$2")
  details+=("$3")
  case "$1" in FAIL) fails=$((fails + 1)) ;; SKIP) incomplete=$((incomplete + 1)) ;; esac
  printf '  %-5s %-34s %s\n' "$1" "$2" "$3" >&2
}

cafile_args=()
curl_ca=()
if [ -n "$cacert" ]; then
  cafile_args=(-CAfile "$cacert" -no-CApath)
  curl_ca=(--cacert "$cacert")
fi
target() { printf '%s' "${connect_ip:-$1}"; }
resolve_args() { # host -> --resolve args when connecting to a fixed IP
  if [ -n "$connect_ip" ]; then printf -- '--resolve\n%s:%s:%s\n' "$1" "$https_port" "$connect_ip"; fi
}

echo "LiveKit proof: signalling $rtc_host, TURN/TLS $turn_host${connect_ip:+, connecting to $connect_ip}" >&2
echo "  $(date -u +%Y-%m-%dT%H:%M:%SZ) from $(hostname 2> /dev/null || echo unknown)" >&2
echo >&2

# ------------------------------------------------------------------------------------------------------------- DNS
dns_a() {
  if command -v dig > /dev/null 2>&1; then dig +short +time=3 +tries=1 A "$1" 2> /dev/null | grep -E '^[0-9.]+$'
  elif command -v getent > /dev/null 2>&1; then getent ahostsv4 "$1" 2> /dev/null | awk '{print $1}' | sort -u
  else node -e 'require("dns").resolve4(process.argv[1],(e,a)=>{if(!e)console.log(a.join("\n"))})' "$1"; fi
}
if [ -n "$connect_ip" ]; then
  row INFO "dns" "skipped: connecting to $connect_ip directly"
else
  dns_hosts=("$rtc_host")
  [ "$turn_host" = "$rtc_host" ] || dns_hosts+=("$turn_host")
  for host in "${dns_hosts[@]}"; do
    answers="$(dns_a "$host" | sort -u | tr '\n' ' ')"
    answers="${answers% }"
    if [ -z "$answers" ]; then
      row FAIL "dns $host" "does not resolve (needs a DNS-only A record)"
    elif [ -n "$expect_ip" ] && [ "$answers" != "$expect_ip" ]; then
      row FAIL "dns $host" "resolves to $answers, expected $expect_ip (Cloudflare proxy on?)"
    else
      row PASS "dns $host" "$answers"
      [ -n "$expect_ip" ] || expect_ip="$answers"
    fi
  done
fi

# -------------------------------------------------------------------------------------------------------------- TLS
tls_row() { # host port alpn(or empty) label
  local host="$1" port="$2" alpn="$3" label="$4" out cert verdict days end issuer san
  local alpn_args=()
  [ -z "$alpn" ] || alpn_args=(-alpn "$alpn")
  out="$(timeout 12 openssl s_client -connect "$(target "$host"):$port" -servername "$host" "${alpn_args[@]}" -verify_return_error -verify_hostname "$host" "${cafile_args[@]}" -showcerts < /dev/null 2>&1 || true)"
  cert="$(printf '%s\n' "$out" | awk '/BEGIN CERTIFICATE/{f=1} f{print} /END CERTIFICATE/{exit}')"
  if [ -z "$cert" ]; then
    row FAIL "tls $label" "no certificate from $(target "$host"):$port for SNI $host ($(printf '%s\n' "$out" | grep -m1 -iE 'error|refused|timed out|unreachable|reset' || echo 'no answer'))"
    return
  fi
  verdict="$(printf '%s\n' "$out" | grep -m1 -E 'Verify return code|Verification' || true)"
  if ! printf '%s\n' "$verdict" | grep -qE 'return code: 0|Verification: OK'; then
    row FAIL "tls $label" "certificate does not verify: ${verdict:-unknown}"
    return
  fi
  end="$(printf '%s\n' "$cert" | openssl x509 -noout -enddate 2> /dev/null | cut -d= -f2)"
  issuer="$(printf '%s\n' "$cert" | openssl x509 -noout -issuer 2> /dev/null | sed 's/^issuer= *//' | cut -c1-48)"
  san="$(printf '%s\n' "$cert" | openssl x509 -noout -checkhost "$host" 2> /dev/null || true)"
  days=$(( ($(date -d "$end" +%s) - $(date +%s)) / 86400 ))
  if ! printf '%s' "$san" | grep -q 'does match'; then
    row FAIL "tls $label" "certificate does not cover $host ($san)"
  elif [ "$days" -lt "$min_days" ]; then
    row FAIL "tls $label" "expires in $days days ($end), need $min_days: certbot renews at 30 days left, so renewal is not working (certbot.timer, deploy hooks; docs/livekit-server.md, TLS)"
  else
    row PASS "tls $label" "chain verifies, $host covered, expires in $days days ($issuer)"
  fi
}

if [ "$plain" = 1 ]; then
  row INFO "tls $rtc_host" "skipped (--plain)"
else
  tls_row "$rtc_host" "$https_port" "http/1.1" "$rtc_host (wss)"
fi
tls_row "$turn_host" "$turn_tls_port" "" "$turn_host (turns :$turn_tls_port)"

# ---------------------------------------------------------------------------------------------------- signalling
scheme=https
[ "$plain" = 1 ] && scheme=http
mapfile -t resolve_rtc < <(resolve_args "$rtc_host")
health="$(curl --silent --show-error --max-time 8 --http1.1 "${curl_ca[@]}" "${resolve_rtc[@]}" "$scheme://$rtc_host:$https_port/" 2>&1 || true)"
if [ "$health" = "OK" ]; then row PASS "signalling health" "GET / -> OK"; else row FAIL "signalling health" "GET $scheme://$rtc_host:$https_port/ -> ${health:-no answer} (expected OK)"; fi

if [ -z "${LIVEKIT_API_KEY:-}" ] || [ -z "${LIVEKIT_API_SECRET:-}" ]; then
  row FAIL "api key pair" "LIVEKIT_API_KEY / LIVEKIT_API_SECRET are not set in the environment: no join can be proven"
else
  room="proof-$(date +%s)-$$"
  token="$(node "$probe" token "$room" proof-validate 2> /dev/null || true)"
  code="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 8 --http1.1 "${curl_ca[@]}" "${resolve_rtc[@]}" "$scheme://$rtc_host:$https_port/rtc/validate?access_token=$token" 2> /dev/null || true)"
  bad="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 8 --http1.1 "${curl_ca[@]}" "${resolve_rtc[@]}" "$scheme://$rtc_host:$https_port/rtc/validate?access_token=not.a.token" 2> /dev/null || true)"
  if [ "$code" = "200" ] && [ "$bad" != "200" ]; then
    row PASS "token validation" "valid token -> 200, forged token -> $bad (the key pair matches the server)"
  else
    row FAIL "token validation" "valid token -> ${code:-none}, forged token -> ${bad:-none} (expected 200 and not 200; a 401 for the valid one means the collector's key pair differs from the server's)"
  fi
  mode=tls
  [ "$plain" = 1 ] && mode=plain
  out="$(node "$probe" ws-join "$rtc_host" "$(target "$rtc_host")" "$https_port" "$mode" "$room-ws" proof-ws "$cacert" 2>&1)" && s=PASS || s=FAIL
  row "$s" "signalling join (wss)" "$out"
fi

# ------------------------------------------------------------------------------------------------------ TURN / ICE
turn443_ok=unknown
if [ "$split" = 1 ]; then
  # The host's nginx stream split serves TURN/TLS on the advertised port (443): that row is required. 5349 is only the split's upstream on 127.0.0.1.
  out="$(node "$probe" stun-tls "$(target "$turn_host")" "$turn_tls_port" "$turn_host" "$cacert" 2>&1)" && s=PASS || s=FAIL
  row "$s" "turn/tls $turn_tls_port (via the stream split)" "$out"
  [ "$s" = PASS ] && turn443_ok=yes || turn443_ok=no
  if [ "$turn_tls_port" != 5349 ] && [ "$plain" != 1 ]; then
    out="$(node "$probe" stun-tls "$(target "$turn_host")" 5349 "$turn_host" "$cacert" 2>&1)" || true
    row INFO "turn/tls 5349 (internal)" "${out:-no answer} (not required from outside: it is only the upstream of the stream split on 127.0.0.1)"
  fi
elif [ "$turn_tls_port" = "$https_port" ]; then
  out="$(node "$probe" stun-tls "$(target "$turn_host")" "$turn_tls_port" "$turn_host" "$cacert" 2>&1)" && s=PASS || s=FAIL
  row "$s" "turn/tls $turn_tls_port (also 443)" "$out"
  [ "$s" = PASS ] && turn443_ok=yes || turn443_ok=no
else
  out="$(node "$probe" stun-tls "$(target "$turn_host")" "$turn_tls_port" "$turn_host" "$cacert" 2>&1)" && s=PASS || s=FAIL
  row "$s" "turn/tls $turn_tls_port" "$out"
  if [ "$plain" = 1 ]; then
    row INFO "turn/tls on 443" "skipped (--plain)"
  else
    # LiveKit hardcodes turns:<turn host>:443 in what it tells browsers, whatever tls_port is: only the optional nginx stream split serves it.
    out="$(node "$probe" stun-tls "$(target "$turn_host")" "$https_port" "$turn_host" "$cacert" 2>&1)" && { s=PASS; turn443_ok=yes; } || { s=INFO; turn443_ok=no; }
    row "$s" "turn/tls on 443 (advertised)" "${out:-no answer} $([ "$s" = INFO ] && echo '(expected unless the optional 443 split is on: browsers are told this URL)')"
  fi
fi
out="$(node "$probe" tcp "$(target "$rtc_host")" "$tcp_port" 2>&1)" && s=PASS || s=FAIL
row "$s" "ice/tcp $tcp_port" "$out"
out="$(node "$probe" stun-udp "$(target "$turn_host")" "$turn_udp_port" 2>&1)" && s=PASS || s=FAIL
row "$s" "turn/udp $turn_udp_port (STUN)" "$out"
out="$(node "$probe" udp-open "$(target "$rtc_host")" "$udp_port" 2>&1)" && s=INFO || s=FAIL
row "$s" "ice/udp $udp_port" "$out"

# ---------------------------------------------------------------------------------------------------------- media
if [ -n "$browser_modes" ]; then
  IFS=',' read -r -a modes <<< "$browser_modes"
  for mode in "${modes[@]}"; do
    case "$mode" in udp | relay-tls) ;; *) row FAIL "browser $mode" "unknown mode (udp, relay-tls)"; continue ;; esac
    if [ "$mode" = relay-tls ] && [ "$turn443_ok" = no ]; then
      row FAIL "browser join: relay-tls" "LiveKit tells browsers turns:$turn_host:443 and nothing serves TURN/TLS there (TURN/TLS is on $turn_tls_port; enable the optional 443 split, docs/livekit-server.md)"
      continue
    fi
    if [ -z "${LIVEKIT_API_KEY:-}" ] || [ -z "${LIVEKIT_API_SECRET:-}" ]; then row SKIP "browser $mode" "no key pair in the environment"; continue; fi
    ws_scheme=wss
    [ "$plain" = 1 ] && ws_scheme=ws
    out="$(node "$here/proof/browser-join.mjs" --url "$ws_scheme://$rtc_host:$https_port" --mode "$mode" --udp-port "$udp_port" --chrome "$chrome" 2>&1)"
    rc=$?
    summary="$(printf '%s\n' "$out" | grep -E '^(PASS|FAIL):' | tail -1)"
    summary="${summary:-$(printf '%s\n' "$out" | tail -1)}"
    if [ "$rc" = 0 ]; then row PASS "browser join: $mode" "${summary#PASS: }"; else row FAIL "browser join: $mode" "${summary#FAIL: }"; fi
  done
else
  row INFO "browser join" "not requested: add --browser udp (and relay-tls once TURN/TLS is served on 443) for the real-media rows of the go-live check"
fi

# ------------------------------------------------------------------------------------------------------- verdict
echo >&2
pass=0
for s in "${statuses[@]}"; do [ "$s" = PASS ] && pass=$((pass + 1)); done
printf '%-5s  %-34s  %s\n' STATUS CHECK DETAIL
for i in "${!names[@]}"; do printf '%-5s  %-34s  %s\n' "${statuses[$i]}" "${names[$i]}" "${details[$i]}"; done
echo
if [ "$fails" -gt 0 ]; then
  echo "VERDICT: FAIL ($fails failed, $pass passed)"
  exit 1
elif [ "$incomplete" -gt 0 ]; then
  echo "VERDICT: INCOMPLETE ($incomplete skipped, $pass passed)"
  exit 3
fi
echo "VERDICT: PASS ($pass passed)"

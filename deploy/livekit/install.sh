#!/usr/bin/env bash
# Prepares the LiveKit media server (LiveKit + Caddy layer 4) of SyncRecord on the VPS.
#
#   bash deploy/livekit/install.sh                 # DRY RUN (default): checks, root steps and the plan; changes nothing
#   bash deploy/livekit/install.sh --apply         # does the non-root steps of the plan
#
# Options: --dir DIR (install dir, default /opt/livekit or $LIVEKIT_INSTALL_DIR), --apply, --help.
#
# What it never does: call sudo, run as root, touch ufw, create /opt/livekit, change group membership or DNS. Those are
# the numbered ROOT STEPS it prints for a human (a decision card in docs/livekit-server.md); the next run verifies the
# ones this account can observe. Idempotent: a second --apply on a converged host changes and restarts nothing.
#
# Exit codes: 0 ok · 1 a precondition or validation failed · 2 refused or bad usage · 3 --apply blocked by pending root steps.
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
apply=0
dir="${LIVEKIT_INSTALL_DIR:-/opt/livekit}"

usage() { sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) apply=1 ;;
    --dir) shift; [ $# -gt 0 ] || { echo "install.sh: --dir needs a value" >&2; exit 2; }; dir="$1" ;;
    -h | --help) usage; exit 0 ;;
    *) echo "install.sh: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [ "$(id -u)" = "0" ]; then
  echo "install.sh: refusing to run as root. Run it as the deploy user: root-only steps are printed for a human, never executed." >&2
  exit 2
fi
user="$(id -un)"
group="$(id -gn)"

fails=0
warns=0
ok() { printf '  [ ok ] %s\n' "$*"; }
info() { printf '  [info] %s\n' "$*"; }
warn() { printf '  [warn] %s\n' "$*"; warns=$((warns + 1)); }
fail() { printf '  [FAIL] %s\n' "$*"; fails=$((fails + 1)); }
section() { printf '\n==> %s\n' "$*"; }
have() { command -v "$1" > /dev/null 2>&1; }

# ---------------------------------------------------------------------------------------------------------- settings
# .env is parsed, never sourced: KEY=VALUE lines only, no quoting, no expansion.
declare -A cfg=()
read_env_file() {
  local file="$1" line key value
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    [ "$key" != "$line" ] || continue
    value="${value%"${value##*[![:space:]]}"}"
    cfg["$key"]="$value"
  done < "$file"
}

env_file="$dir/.env"
env_source="$env_file"
if [ -f "$env_file" ]; then
  read_env_file "$env_file"
else
  env_source="$here/.env.example (the install dir has no .env yet)"
  read_env_file "$here/.env.example"
fi
get() { printf '%s' "${cfg[$1]:-}"; }

rtc_host="$(get RTC_HOST)"
turn_host="$(get TURN_HOST)"
public_ip="$(get PUBLIC_IP)"
acme_email="$(get ACME_EMAIL)"
acme_ca="$(get ACME_CA)"

# --------------------------------------------------------------------------------------------------- root-step ledger
root_pending=()
root_cmds=()
add_root_step() { root_pending+=("$1"); root_cmds+=("$2"); }

print_root_steps() {
  local i
  section "ROOT STEPS (never executed by this script; a human with a decision card runs them as root)"
  if [ ${#root_pending[@]} -eq 0 ]; then
    info "none pending that this account can observe"
  else
    for i in "${!root_pending[@]}"; do
      printf '  %d. %s\n       %s\n' $((i + 1)) "${root_pending[$i]}" "${root_cmds[$i]}"
    done
  fi
  cat << EOF
  U. Firewall (ufw). This script cannot read ufw (it needs root), so it cannot verify this step: run proof.sh from outside.
       Order matters; SSH is allowed BEFORE the default policy and before enabling, so enabling cannot cut your session:
       ufw allow 22/tcp
       ufw allow in on tailscale0
       ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 7881/tcp && ufw allow 7882/udp && ufw allow 3478/udp
       ufw allow from 172.16.0.0/12 to $public_ip port 443 proto tcp   # the collector container reaches LiveKit's admin API through the public name
       ufw default deny incoming && ufw default allow outgoing
       ufw status verbose   # review, then: ufw enable
       (the OVH edge: nothing to open unless an OVH firewall is configured for this VPS)
EOF
}

# --------------------------------------------------------------------------------------------- validate settings
section "Settings ($env_source)"
valid_host() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]]; }
valid_ipv4() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && ! [[ "$1" =~ (^|\.)(25[6-9]|2[6-9][0-9]|[3-9][0-9]{2})(\.|$) ]]; }
if valid_host "$rtc_host"; then ok "RTC_HOST=$rtc_host"; else fail "RTC_HOST is not a hostname: '$rtc_host'"; fi
if valid_host "$turn_host"; then ok "TURN_HOST=$turn_host"; else fail "TURN_HOST is not a hostname: '$turn_host'"; fi
if [ -n "$rtc_host" ] && [ "$rtc_host" = "$turn_host" ]; then
  fail "RTC_HOST and TURN_HOST are the same name: Caddy routes wss and TURN/TLS on 443 by SNI, so they must differ"
fi
if valid_ipv4 "$public_ip"; then ok "PUBLIC_IP=$public_ip"; else fail "PUBLIC_IP is not an IPv4 address: '$public_ip'"; fi
email_re='^[^@[:space:]"\\]+@[^@[:space:]"\\]+\.[a-z]{2,}$'
placeholder_re='@example\.(invalid|com|org)$'
if [[ "$acme_email" =~ $email_re ]] && [[ ! "$acme_email" =~ $placeholder_re ]]; then
  ok "ACME_EMAIL is set"
else
  fail "ACME_EMAIL is still a placeholder ('$acme_email'): the real contact address is a decision of Daniel (card c)"
fi
if [[ "$acme_ca" =~ ^https://[A-Za-z0-9./_-]+$ ]]; then ok "ACME_CA=$acme_ca"; else fail "ACME_CA must be an https URL: '$acme_ca'"; fi
for k in LIVEKIT_API_KEY LIVEKIT_API_SECRET; do
  v="$(get "$k")"
  if [ -n "$v" ] && ! [[ "$v" =~ ^[A-Za-z0-9_-]{16,}$ ]]; then fail "$k must be 16+ characters of [A-Za-z0-9_-]"; fi
done

# ----------------------------------------------------------------------------------------------- root-step checks
section "Root steps already done? (read-only)"
dir_ok=0
if [ -d "$dir" ] && [ -w "$dir" ] && [ "$(stat -c %U "$dir" 2> /dev/null || echo '?')" = "$user" ]; then
  dir_ok=1
  ok "install dir $dir exists and belongs to $user"
else
  info "install dir $dir is missing or not owned by $user"
  add_root_step "Create the install directory, owned by the deploy user" "install -d -o $user -g $group -m 0750 $dir"
fi

docker_ok=0
if have docker && docker info > /dev/null 2>&1; then
  docker_ok=1
  ok "docker daemon reachable by $user"
elif have docker; then
  info "docker is installed but $user cannot talk to the daemon"
  add_root_step "Let the deploy user run docker, then log in again" "usermod -aG docker $user"
else
  fail "docker is not installed (apt: docker.io or docker-ce, plus the compose plugin)"
fi

# ----------------------------------------------------------------------------------------------------- preconditions
section "Preconditions (read-only)"
compose_ok=0
if [ "$docker_ok" = 1 ] || have docker; then
  if docker compose version > /dev/null 2>&1; then
    compose_ok=1
    ok "docker compose: $(docker compose version --short 2> /dev/null || echo present)"
  else
    fail "the docker compose plugin is missing (apt: docker-compose-v2 or docker-compose-plugin)"
  fi
fi

stack_running=0
if [ "$docker_ok" = 1 ] && [ "$compose_ok" = 1 ] && [ -f "$dir/docker-compose.yml" ]; then
  if [ -n "$(docker compose --project-directory "$dir" ps --status running -q 2> /dev/null || true)" ]; then stack_running=1; fi
fi

resolve_a() {
  local host="$1" out=""
  if have dig; then
    out="$(dig +short +time=3 +tries=1 A "$host" 2> /dev/null | grep -E '^[0-9.]+$' || true)"
  elif have getent; then
    out="$(getent ahostsv4 "$host" 2> /dev/null | awk '{print $1}' | sort -u || true)"
  fi
  printf '%s' "$out"
}
for host in "$rtc_host" "$turn_host"; do
  [ -n "$host" ] || continue
  answers="$(resolve_a "$host")"
  if [ -z "$answers" ]; then
    fail "DNS: $host does not resolve (DNS only A record -> $public_ip needed; Cloudflare proxy must be off)"
  elif [ "$answers" = "$public_ip" ]; then
    ok "DNS: $host -> $public_ip"
  else
    fail "DNS: $host resolves to $(echo "$answers" | tr '\n' ' ')not $public_ip (a proxied Cloudflare record answers its own addresses: switch it to DNS only)"
  fi
done

if have ip; then
  if ip -o -4 addr show 2> /dev/null | grep -Eq "[[:space:]]${public_ip//./\\.}/"; then
    ok "PUBLIC_IP $public_ip is assigned to a local interface (host networking can bind it)"
  else
    fail "PUBLIC_IP $public_ip is not assigned to any local interface (NAT'd address? every listener binds PUBLIC_IP)"
  fi
else
  warn "ip(8) not found: could not check that PUBLIC_IP is a local address"
fi

# listeners(proto) prints "addr port" per listening socket: ss -H -l{t|u}n, zone ids (%tailscale0) removed.
listeners() {
  local flag="$1"
  have ss || return 0
  ss -H "-l${flag}n" 2> /dev/null | awk '{
    a=$4; p=a; sub(/.*:/, "", p); sub(/:[0-9]+$/, "", a); gsub(/[][]/, "", a); sub(/%.*/, "", a); print a, p
  }' || true
}
# conflict PROTO(t|u) PORT BIND(any|ip) -> prints the offending listener addresses, or nothing
conflict() {
  local flag="$1" port="$2" bind="$3"
  listeners "$flag" | awk -v port="$port" -v bind="$bind" '
    $2 == port {
      wild = ($1 == "0.0.0.0" || $1 == "*" || $1 == "::")
      if (bind == "any" || wild || $1 == bind) print $1
    }' | sort -u | tr '\n' ' '
}
if ! have ss; then
  warn "ss not found: ports were not checked"
elif [ "$stack_running" = 1 ]; then
  info "the livekit stack is already running here: its own listeners are expected, port collisions not checked"
else
  check_port() { # flag port bind label
    local who
    who="$(conflict "$1" "$2" "$3")"
    if [ -n "$who" ]; then fail "port $2/$([ "$1" = t ] && echo tcp || echo udp) ($4) is already bound on: $who"; else ok "port $2/$([ "$1" = t ] && echo tcp || echo udp) free ($4)"; fi
  }
  check_port t 443 "$public_ip" "wss + TURN/TLS on $public_ip only"
  check_port t 80 "$public_ip" "ACME HTTP-01"
  check_port t 7881 any "ICE/TCP"
  check_port u 7882 any "ICE/UDP mux"
  check_port u 3478 "$public_ip" "TURN/UDP"
  check_port t 5349 "$public_ip" "TURN behind Caddy"
  check_port t 7880 127.0.0.1 "signalling behind Caddy"
  check_port t 6789 127.0.0.1 "metrics"
  others="$(listeners t | awk -v pub="$public_ip" '$2 == 443 && $1 != pub && $1 != "0.0.0.0" && $1 != "*" && $1 != "::" && $1 != "127.0.0.1" {print $1}' | sort -u | tr '\n' ' ')"
  [ -z "$others" ] || info "443/tcp is also held on $others(tailscaled): no collision, everything here binds $public_ip:443 explicitly"
fi

if [ "$dir_ok" = 1 ]; then probe="$dir"; else probe="$(dirname "$dir")"; fi
free_kib="$(df -Pk "$probe" 2> /dev/null | awk 'NR==2 {print $4}' || true)"
if [ -z "$free_kib" ]; then
  warn "could not read free disk space of $probe"
elif [ "$free_kib" -lt 2097152 ]; then
  fail "disk: only $((free_kib / 1024)) MiB free on $probe (need 2048 MiB for images, certificates and logs)"
else
  ok "disk: $((free_kib / 1024)) MiB free on $probe"
fi

if have timedatectl; then
  synced="$(timedatectl show -p NTPSynchronized --value 2> /dev/null || echo unknown)"
  if [ "$synced" = "yes" ]; then ok "clock is NTP-synchronised (ACME and JWT validity need it)"; else fail "clock is not NTP-synchronised (timedatectl: NTPSynchronized=$synced)"; fi
else
  warn "timedatectl not found: clock synchronisation not checked"
fi

if have nproc && [ -r /proc/meminfo ]; then
  info "host: $(nproc) vCPU, $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo) MiB RAM (limits in docker-compose.yml assume 6 vCPU / 12 GB)"
fi
if have ufw; then
  if ufw_out="$(ufw status 2> /dev/null)"; then info "ufw: $(echo "$ufw_out" | head -1)"; else info "ufw: status not readable without root"; fi
fi

# --------------------------------------------------------------------------------------------- rendering and plan
render() { # template outfile
  local content var value
  content="$(cat "$1")"
  for var in RTC_HOST TURN_HOST PUBLIC_IP ACME_EMAIL ACME_CA; do
    value="$(get "$var")"
    content="${content//\$\{$var\}/$value}"
  done
  if grep -Eq '\$\{[A-Z_]+\}' <<< "$content"; then
    echo "install.sh: unreplaced placeholder left in $1" >&2
    return 1
  fi
  printf '%s\n' "$content" > "$2"
}

stage=""
cleanup() { if [ -n "$stage" ] && [ -d "$stage" ]; then rm -r "$stage"; fi; }
trap cleanup EXIT
stage="$(mktemp -d)"

section "Plan"
# The key pair: existing values are kept, empty ones are generated on --apply. In a dry run nothing is generated.
api_key="$(get LIVEKIT_API_KEY)"
api_secret="$(get LIVEKIT_API_SECRET)"
generate_keys=0
if [ -z "$api_key" ] || [ -z "$api_secret" ]; then generate_keys=1; fi

new_env="$stage/env.new"
if [ -f "$env_file" ]; then cp "$env_file" "$new_env"; else cp "$here/.env.example" "$new_env"; fi
chmod 600 "$new_env"
if [ "$generate_keys" = 1 ]; then
  if [ "$apply" = 1 ]; then
    have openssl || { echo "install.sh: openssl is needed to generate the API key pair" >&2; exit 1; }
    api_key="srk$(openssl rand -hex 8)"
    api_secret="$(openssl rand -hex 32)"
  else
    api_key="PLAN-ONLY-KEY-0000000000"
    api_secret="PLAN-ONLY-SECRET-00000000000000000000"
  fi
  tmp_env="$stage/env.keys"
  awk -v k="$api_key" -v s="$api_secret" '
    /^LIVEKIT_API_KEY=/ { print "LIVEKIT_API_KEY=" k; next }
    /^LIVEKIT_API_SECRET=/ { print "LIVEKIT_API_SECRET=" s; next }
    { print }' "$new_env" > "$tmp_env"
  grep -q '^LIVEKIT_API_KEY=' "$tmp_env" || printf 'LIVEKIT_API_KEY=%s\n' "$api_key" >> "$tmp_env"
  grep -q '^LIVEKIT_API_SECRET=' "$tmp_env" || printf 'LIVEKIT_API_SECRET=%s\n' "$api_secret" >> "$tmp_env"
  mv "$tmp_env" "$new_env"
  chmod 600 "$new_env"
  cfg[LIVEKIT_API_KEY]="$api_key"
  cfg[LIVEKIT_API_SECRET]="$api_secret"
fi

if [ ! -f "$env_file" ]; then
  info "would create $env_file (mode 0600) from .env.example, with a generated API key pair (never printed)"
elif [ "$generate_keys" = 1 ]; then
  info "would fill the empty API key pair in $env_file (never printed)"
else
  ok "$env_file exists with an API key pair (kept as is, mode $(stat -c %a "$env_file" 2> /dev/null || echo '?'))"
  mode="$(stat -c %a "$env_file" 2> /dev/null || echo 600)"
  [ "$mode" = "600" ] || fail "$env_file has mode $mode: it holds the API secret and must be 0600 (chmod 600)"
fi

render_ok=1
render "$here/livekit.yaml.tmpl" "$stage/livekit.yaml" || render_ok=0
render "$here/caddy.json.tmpl" "$stage/caddy.json" || render_ok=0
cp "$here/docker-compose.yml" "$stage/docker-compose.yml"
if [ "$render_ok" = 0 ]; then fail "rendering failed"; fi

changed=()
for f in livekit.yaml caddy.json docker-compose.yml; do
  if [ ! -f "$dir/$f" ]; then
    info "would create $dir/$f"
    changed+=("$f")
  elif cmp -s "$stage/$f" "$dir/$f"; then
    ok "$f unchanged"
  else
    info "would change $dir/$f:"
    diff -u --label "current/$f" --label "planned/$f" "$dir/$f" "$stage/$f" | sed 's/^/        /' || true
    changed+=("$f")
  fi
done

validate_ok=0
if [ "$compose_ok" = 1 ] && [ "$render_ok" = 1 ]; then
  if docker compose --project-directory "$stage" --env-file "$new_env" -f "$stage/docker-compose.yml" config -q > "$stage/compose.out" 2>&1; then
    validate_ok=1
    ok "docker compose config: rendered files validate"
  else
    fail "docker compose config rejected the rendered files:"
    sed 's/^/        /' "$stage/compose.out"
  fi
fi

echo "  commands --apply would run (as $user):"
echo "    docker compose --project-directory $dir up -d --remove-orphans"
echo "    docker compose --project-directory $dir restart <service>   # only when its rendered file changed on a running stack"
echo "    health probe: http://127.0.0.1:7880/ , listeners, TLS on $public_ip:443 for $rtc_host and $turn_host"

print_root_steps

# ------------------------------------------------------------------------------------------------------------ apply
if [ "$apply" = 0 ]; then
  section "Dry run only"
  echo "  nothing was changed. $fails failed check(s), $warns warning(s). Re-run with --apply when the checks pass and the root steps are done."
  [ "$fails" -eq 0 ] && exit 0 || exit 1
fi

section "Apply"
if [ "$dir_ok" = 0 ] || [ "$docker_ok" = 0 ]; then
  echo "  blocked: root steps above are pending. Nothing was changed." >&2
  exit 3
fi
# The one write that precedes the checks: .env with the generated key pair, so that a human can fill in ACME_EMAIL.
if [ ! -f "$env_file" ] || [ "$generate_keys" = 1 ]; then
  install -m 600 "$new_env" "$env_file"
  ok "wrote $env_file (mode 0600; the API key pair is not shown, read it there)"
fi
if [ "$fails" -gt 0 ] || [ "$validate_ok" = 0 ]; then
  echo "  blocked: $fails failed check(s) (or validation did not pass). Fix them (settings live in $env_file) and re-run; nothing else was changed." >&2
  exit 1
fi
for f in "${changed[@]}"; do
  install -m 644 "$stage/$f" "$dir/$f"
  ok "wrote $dir/$f"
done

compose() { docker compose --project-directory "$dir" "$@"; }
declare -A svc_of=([livekit.yaml]=livekit [caddy.json]=caddy)
was_running=()
for svc in livekit caddy; do
  if [ -n "$(compose ps --status running -q "$svc" 2> /dev/null || true)" ]; then was_running+=("$svc"); fi
done
compose up -d --remove-orphans
for f in "${changed[@]}"; do
  svc="${svc_of[$f]:-}"
  [ -n "$svc" ] || continue
  if printf '%s\n' "${was_running[@]:-}" | grep -qx "$svc"; then
    compose restart "$svc"
    ok "restarted $svc (its config changed)"
  fi
done

section "Health probe"
healthy=0
for _ in $(seq 1 30); do
  if [ "$(curl -fsS --max-time 3 http://127.0.0.1:7880/ 2> /dev/null || true)" = "OK" ]; then healthy=1; break; fi
  sleep 2
done
if [ "$healthy" = 1 ]; then ok "LiveKit answers OK on 127.0.0.1:7880"; else fail "LiveKit did not answer on 127.0.0.1:7880 (docker compose logs livekit)"; fi

check_listener() { # flag port label
  if listeners "$1" | awk -v port="$2" '$2 == port {found=1} END {exit !found}'; then ok "listening: $2/$([ "$1" = t ] && echo tcp || echo udp) ($3)"; else fail "not listening: $2/$([ "$1" = t ] && echo tcp || echo udp) ($3)"; fi
}
check_listener t 7881 "ICE/TCP"
check_listener u 7882 "ICE/UDP"
check_listener u 3478 "TURN/UDP"
check_listener t 443 "Caddy"

tls_probe() { # host alpn
  have openssl || return 2
  timeout 8 openssl s_client -connect "$public_ip:443" -servername "$1" -alpn "$2" < /dev/null 2> /dev/null | openssl x509 -noout -subject -issuer 2> /dev/null
}
for pair in "$rtc_host:http/1.1" "$turn_host:stun.turn"; do
  host="${pair%%:*}"
  alpn="${pair#*:}"
  seen=""
  for _ in $(seq 1 12); do
    seen="$(tls_probe "$host" "$alpn" || true)"
    [ -z "$seen" ] || break
    sleep 5
  done
  if [ -n "$seen" ]; then ok "TLS: $host presents a certificate ($(echo "$seen" | tr '\n' ' '))"; else warn "TLS: no certificate for $host yet (ACME in progress? docker compose logs caddy)"; fi
done

if [ "$fails" -gt 0 ]; then
  echo "  apply finished with $fails failed probe(s)." >&2
  exit 1
fi
echo
echo "  applied. Next: run deploy/livekit/proof.sh from a machine OUTSIDE this host (docs/livekit-server.md, card e)."

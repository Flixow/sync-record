#!/usr/bin/env bash
# Plans and prepares the LiveKit media server of SyncRecord on the VPS that already runs a native livekit.service and nginx.
#
#   bash deploy/livekit/install.sh                 # DRY RUN (default): reads the host, prints the plan and every conflict; changes nothing
#   bash deploy/livekit/install.sh --apply         # writes the key pair and the rendered bundle into the setup dir (no root needed)
#
# Options: --dir DIR (setup dir, default $HOME/livekit-setup or $LIVEKIT_INSTALL_DIR), --apply, --help.
#
# What it never does: call sudo, run as root, touch /etc, nginx, systemd, certbot, ufw, DNS or any running service. Everything that
# changes the host is in <setup dir>/bundle/root-steps.sh, which a human runs as root after the decision cards (it prints by default).
# Idempotent: a second dry run prints the same plan, a second --apply rewrites nothing.
#
# Existing 443 stream split (an nginx `stream {}` with ssl_preread on PUBLIC_IP:443; EXISTING_STREAM_SPLIT=auto|yes|no): detected, and then
# only the livekit step is planned: no nginx, certificate, DNS or ACME change, ACME_EMAIL and TURN_HOST are not needed (docs/livekit-server.md).
#
# Exit codes: 0 ok · 1 a check failed · 2 refused or bad usage.
set -euo pipefail
shopt -u patsub_replacement 2> /dev/null || true

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
apply=0
dir="${LIVEKIT_INSTALL_DIR:-$HOME/livekit-setup}"

usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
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
  echo "install.sh: refusing to run as root. Run it as the deploy user: root-only steps are in the bundle for a human, never executed here." >&2
  exit 2
fi
user="$(id -un)"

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
  env_source="$here/.env.example (the setup dir has no .env yet)"
  read_env_file "$here/.env.example"
fi
get() { printf '%s' "${cfg[$1]:-}"; }

rtc_host="$(get RTC_HOST)"
turn_host="$(get TURN_HOST)"
public_ip="$(get PUBLIC_IP)"
acme_email="$(get ACME_EMAIL)"
acme_ca="$(get ACME_CA)"
cpu_quota="$(get LIVEKIT_CPU_QUOTA)"
memory_max="$(get LIVEKIT_MEMORY_MAX)"
turn_on_443="$(get TURN_ON_443)"
# A setting is read from the environment first, then from .env (the tests and a one-off run override .env that way).
setting() { local v="${!1:-}"; [ -n "$v" ] || v="$(get "$1")"; printf '%s' "$v"; }
split_setting="$(setting EXISTING_STREAM_SPLIT)"
split_setting="${split_setting:-auto}"
turn_cert_setting="$(setting TURN_CERT_FILE)"
turn_key_setting="$(setting TURN_KEY_FILE)"

# Host layout. The defaults are Ubuntu's; the environment overrides exist so the tests can point them at a sandbox.
livekit_unit="${LIVEKIT_UNIT:-livekit}"
livekit_bin="${LIVEKIT_BIN:-/usr/local/bin/livekit-server}"
livekit_conf_dir="${LIVEKIT_CONF_DIR:-/etc/livekit}"
nginx_dir="${NGINX_DIR:-/etc/nginx}"
systemd_dir="${SYSTEMD_DIR:-/etc/systemd/system}"
acme_webroot="${ACME_WEBROOT:-/var/www/letsencrypt}"
le_live_dir="${LETSENCRYPT_LIVE_DIR:-/etc/letsencrypt/live}"
le_hook_dir="${LETSENCRYPT_HOOK_DIR:-/etc/letsencrypt/renewal-hooks/deploy}"
meminfo="${LIVEKIT_MEMINFO:-/proc/meminfo}"
# The collector keeps its standing node limits (4 CPUs, 4 GiB); the SFU must fit in what is left.
collector_cpu_pct=400
collector_mem_mib=4096
os_reserve_mib=2048

# ------------------------------------------------------------------------------- existing 443 stream split (read-only)
# An nginx `stream {}` that listens on PUBLIC_IP:443 with ssl_preread already splits that port between nginx (ALPN h2 / http/1.1 or SNI)
# and LiveKit's TURN/TLS. Planning an http `listen PUBLIC_IP:443` next to it would pass `nginx -t` and fail on reload (bind() 98), and a
# TURN bind restricted to PUBLIC_IP would refuse the stream's upstream on 127.0.0.1:5349. The scan reads nginx.conf and modules-enabled/*.conf
# (the main-context files of Ubuntu's nginx) and understands blocks and comments. Output, tab separated:
#   L file listen preread(0|1)      one line per `listen` of a stream server
#   U file host:port                one line per `server` of a stream upstream
scan_streams() {
  awk '
    function trim(s) { gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", s); return s }
    function parse(t, f,    i, n, c, buf, depth, w, nl, k, pre, listens) {
      n = length(t); buf = ""; depth = 0; nl = 0; pre = 0
      for (i = 1; i <= n; i++) {
        c = substr(t, i, 1)
        if (c == "{") {
          depth++
          split(trim(buf), w, /[ \t\r\n]+/)
          kind[depth] = w[1]
          instream[depth] = (w[1] == "stream" || instream[depth - 1] == 1) ? 1 : 0
          if (w[1] == "server" && instream[depth - 1] == 1) { nl = 0; pre = 0 }
          buf = ""
        } else if (c == "}") {
          if (depth > 0 && kind[depth] == "server" && instream[depth - 1] == 1) {
            for (k = 1; k <= nl; k++) print "L\t" f "\t" listens[k] "\t" pre
          }
          if (depth > 0) depth--
          buf = ""
        } else if (c == ";") {
          split(trim(buf), w, /[ \t\r\n]+/)
          if (depth > 0 && instream[depth] == 1) {
            if (kind[depth] == "server") {
              if (w[1] == "listen") listens[++nl] = w[2]
              if (w[1] == "ssl_preread" && w[2] == "on") pre = 1
            } else if (kind[depth] == "upstream" && w[1] == "server") {
              print "U\t" f "\t" w[2]
            }
          }
          buf = ""
        } else {
          buf = buf c
        }
      }
    }
    FNR == 1 { if (NR > 1) parse(text, file); file = FILENAME; text = "" }
    { sub(/#.*/, ""); text = text $0 "\n" }
    END { if (NR > 0) parse(text, file) }
  ' "$@"
}
nginx_conf="$nginx_dir/nginx.conf"
stream_listens=() # "file: listen ADDR (ssl_preread on|off)" for every stream listen on PUBLIC_IP:443 or the wildcard 443
stream_preread=0
stream_upstreams=""
if [ -r "$nginx_conf" ]; then
  stream_files=("$nginx_conf")
  for f in "$nginx_dir"/modules-enabled/*.conf; do
    if [ -f "$f" ] && [ -r "$f" ]; then stream_files+=("$f"); fi
  done
  while IFS=$'\t' read -r kind file a b; do
    if [ "$kind" = L ]; then
      host="*"
      port="$a"
      if [[ "$a" == *:* ]]; then host="${a%:*}"; port="${a##*:}"; fi
      if [ "$port" = 443 ] && { [ "$host" = "$public_ip" ] || [ "$host" = "*" ] || [ "$host" = "0.0.0.0" ]; }; then
        if [ "$b" = 1 ]; then stream_preread=1; stream_listens+=("$file: listen $a (ssl_preread on)"); else stream_listens+=("$file: listen $a (ssl_preread off)"); fi
      fi
    elif [ "$kind" = U ]; then
      stream_upstreams+="$a "
    fi
  done < <(scan_streams "${stream_files[@]}")
fi
split_mode=0
case "$split_setting" in
  auto) if [ "$stream_preread" = 1 ]; then split_mode=1; fi ;;
  yes) split_mode=1 ;;
esac

# ---------------------------------------------------------------------------------------------------- validate settings
section "Settings ($env_source)"
valid_host() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]]; }
valid_ipv4() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && ! [[ "$1" =~ (^|\.)(25[6-9]|2[6-9][0-9]|[3-9][0-9]{2})(\.|$) ]]; }
if valid_host "$rtc_host"; then ok "RTC_HOST=$rtc_host"; else fail "RTC_HOST is not a hostname: '$rtc_host'"; fi
case "$split_setting" in
  auto | yes | no) ;;
  *) fail "EXISTING_STREAM_SPLIT must be auto, yes or no: '$split_setting'" ;;
esac
if [ "$split_mode" = 1 ]; then
  info "EXISTING_STREAM_SPLIT=$split_setting: existing stream split mode (${stream_listens[0]:-nginx config not readable here, forced by the setting})"
  info "this mode changes only the LiveKit config, its key file and a limits drop-in, plus one restart; no nginx, certificate, DNS or ACME change"
  info "TURN_HOST, ACME_EMAIL and ACME_CA are not used in this mode (the TURN domain is RTC_HOST, the certificate is the one nginx already serves)"
  turn_host="$rtc_host"
  acme_email=""
  acme_ca=""
else
  if valid_host "$turn_host"; then ok "TURN_HOST=$turn_host"; else fail "TURN_HOST is not a hostname: '$turn_host'"; fi
  if [ -n "$rtc_host" ] && [ "$rtc_host" = "$turn_host" ]; then
    fail "RTC_HOST and TURN_HOST are the same name: each needs its own certificate (and the optional 443 split routes by SNI)"
  fi
fi
if valid_ipv4 "$public_ip"; then ok "PUBLIC_IP=$public_ip"; else fail "PUBLIC_IP is not an IPv4 address: '$public_ip'"; fi
email_re='^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
placeholder_re='@example\.(invalid|com|org)$'
if [ "$split_mode" = 0 ]; then
  if [[ "$acme_email" =~ $email_re ]] && [[ ! "$acme_email" =~ $placeholder_re ]]; then
    ok "ACME_EMAIL is set"
  else
    fail "ACME_EMAIL is still a placeholder ('$acme_email'): the real contact address is a decision of Daniel (card c)"
  fi
  if [[ "$acme_ca" =~ ^https://[A-Za-z0-9./_-]+$ ]]; then ok "ACME_CA=$acme_ca"; else fail "ACME_CA must be an https URL: '$acme_ca'"; fi
fi
# The TURN/TLS certificate LiveKit reads. Split mode: the pair the host's own deploy hook already keeps fresh. Otherwise: the copy of
# the turn certificate that this plan's deploy hook makes.
turn_cert_file="$livekit_conf_dir/tls/turn/fullchain.pem"
turn_key_file="$livekit_conf_dir/tls/turn/privkey.pem"
if [ "$split_mode" = 1 ]; then
  turn_cert_file="${turn_cert_setting:-$livekit_conf_dir/tls/fullchain.pem}"
  turn_key_file="${turn_key_setting:-$livekit_conf_dir/tls/privkey.pem}"
  for pair in "TURN_CERT_FILE=$turn_cert_file" "TURN_KEY_FILE=$turn_key_file"; do
    if ! [[ "${pair#*=}" =~ ^/[A-Za-z0-9._/-]+$ ]]; then fail "${pair%%=*} must be an absolute path of [A-Za-z0-9._/-]: '${pair#*=}'"; fi
  done
  ok "TURN/TLS certificate $turn_cert_file, key $turn_key_file (written by the host's own deploy hook, not by this plan)"
elif [ -n "$turn_cert_setting$turn_key_setting" ]; then
  info "TURN_CERT_FILE / TURN_KEY_FILE apply only in the existing stream split mode: ignored"
fi
for k in LIVEKIT_API_KEY LIVEKIT_API_SECRET; do
  v="$(get "$k")"
  if [ -n "$v" ] && ! [[ "$v" =~ ^[A-Za-z0-9_-]{16,}$ ]]; then fail "$k must be 16+ characters of [A-Za-z0-9_-]"; fi
done
if [[ "$cpu_quota" =~ ^[1-9][0-9]*%$ ]]; then ok "LIVEKIT_CPU_QUOTA=$cpu_quota"; else fail "LIVEKIT_CPU_QUOTA must look like 200%: '$cpu_quota'"; fi
if [[ "$memory_max" =~ ^[1-9][0-9]*[MG]$ ]]; then ok "LIVEKIT_MEMORY_MAX=$memory_max"; else fail "LIVEKIT_MEMORY_MAX must look like 1G or 768M: '$memory_max'"; fi
case "$turn_on_443" in
  yes)
    if [ "$split_mode" = 1 ]; then
      fail "TURN_ON_443=yes would add a second stream listener on $public_ip:443, but the host already has one (existing stream split mode): set TURN_ON_443=no"
    else
      info "TURN_ON_443=yes: the optional nginx stream split is rendered (off by default; read its section in docs/livekit-server.md)"
    fi
    ;;
  no) if [ "$split_mode" = 1 ]; then ok "TURN_ON_443=no (the host's own stream split serves TURN/TLS on 443)"; else ok "TURN_ON_443=no (TURN/TLS stays on 5349 only)"; fi ;;
  *) fail "TURN_ON_443 must be yes or no: '$turn_on_443'" ;;
esac
for pair in "LIVEKIT_CONF_DIR=$livekit_conf_dir" "NGINX_DIR=$nginx_dir" "SYSTEMD_DIR=$systemd_dir" "ACME_WEBROOT=$acme_webroot" "LETSENCRYPT_LIVE_DIR=$le_live_dir" "LETSENCRYPT_HOOK_DIR=$le_hook_dir"; do
  if ! [[ "${pair#*=}" =~ ^/[A-Za-z0-9._/-]+$ ]]; then fail "${pair%%=*} must be an absolute path of [A-Za-z0-9._/-]: '${pair#*=}'"; fi
done
if ! [[ "$livekit_unit" =~ ^[A-Za-z0-9_.@-]+$ ]]; then fail "LIVEKIT_UNIT is not a unit name: '$livekit_unit'"; fi

# --------------------------------------------------------------------------------------------- what runs here today
section "Existing LiveKit (read-only)"
lk_state="not installed"
unit_text=""
if have systemctl; then
  unit_text="$(systemctl cat "$livekit_unit" 2> /dev/null || true)"
  if [ -n "$unit_text" ]; then lk_state="$(systemctl is-active "$livekit_unit" 2> /dev/null || true)"; fi
fi
lk_user="livekit"
lk_config="$livekit_conf_dir/livekit.yaml"
if [ -z "$unit_text" ]; then
  fail "no systemd unit '$livekit_unit' is readable: this plan keeps the existing native livekit.service (a host without one needs the binary and a unit first, or the docker alternative in docs/livekit-server.md)"
else
  exec_line="$(grep '^ExecStart=.' <<< "$unit_text" | tail -n 1 || true)"
  unit_user="$(sed -nE 's/^User=([A-Za-z0-9_.-]+).*/\1/p' <<< "$unit_text" | tail -n 1)"
  [ -z "$unit_user" ] || lk_user="$unit_user"
  parsed_config="$(sed -nE 's/^ExecStart=.*--config[= ]([^ ]+).*/\1/p' <<< "$exec_line")"
  if [ -n "$parsed_config" ]; then
    lk_config="$parsed_config"
    info "$livekit_unit.service is $lk_state, user $lk_user, reads its config from $lk_config"
  else
    warn "ExecStart of $livekit_unit.service has no --config: the real config path is unknown, the plan assumes $lk_config (root: systemctl cat $livekit_unit)"
  fi
  if ! [[ "$lk_config" =~ ^/[A-Za-z0-9._/-]+$ ]]; then fail "config path of the unit is not a plain absolute path: '$lk_config'"; fi
  if grep -Eq -- '--(keys|key-file|key)([= ]|$)|LIVEKIT_(KEYS|KEY_FILE)' <<< "$unit_text"; then
    warn "the unit itself passes the API keys (--keys / --key-file / LIVEKIT_KEYS in the unit, values not shown): the key drop-in of this plan would come second; remove them from the unit or this plan's key pair is ignored"
  fi
  if [ "$lk_state" = "active" ]; then ok "$livekit_unit.service is active: it is replaced in place (config + drop-in + restart), not reinstalled"; else warn "$livekit_unit.service is $lk_state"; fi
fi
if [ -x "$livekit_bin" ]; then
  lk_version="$("$livekit_bin" --version 2> /dev/null | head -n 1 | sed -nE 's/.*version ([0-9][0-9.]*).*/\1/p' || true)"
  pinned="$(sed -nE 's/^VERSION="([0-9.]+)".*/\1/p' "$here/../../scripts/fetch-livekit-server.sh" 2> /dev/null | head -n 1 || true)"
  if [ -z "$lk_version" ]; then
    warn "$livekit_bin did not report a version"
  elif [ -n "$pinned" ] && [ "$lk_version" != "$pinned" ]; then
    warn "installed LiveKit is $lk_version, the version tested here is $pinned: the rendered livekit.yaml is checked against $pinned only"
  else
    ok "livekit-server $lk_version (the tested version)"
  fi
else
  info "$livekit_bin is not executable by $user: version unknown"
fi
if [ -r "$lk_config" ]; then
  info "current $lk_config is readable by $user: it is diffed below"
else
  info "current $lk_config is not readable by $user (root:livekit): its content is unknown, it will be replaced as a whole (the root step keeps a copy as ${lk_config##*/}.pre-syncrecord)"
fi

section "Existing nginx (read-only)"
snippet_dir="$nginx_dir/conf.d"
nginx_state="not installed"
if have nginx; then
  info "$(nginx -v 2>&1 | head -n 1)"
  nginx_state="$(systemctl is-active nginx 2> /dev/null || echo unknown)"
else
  nginx_state="no nginx binary"
fi
declare -a nginx_files=()
if [ -r "$nginx_conf" ]; then
  nginx_files+=("$nginx_conf")
  includes="$(grep -hE '^[[:space:]]*include[[:space:]]' "$nginx_conf" || true)"
  if grep -q 'conf\.d/' <<< "$includes"; then
    snippet_dir="$nginx_dir/conf.d"
  elif grep -q 'sites-enabled/' <<< "$includes"; then
    snippet_dir="$nginx_dir/sites-enabled"
  elif [ "$split_mode" = 0 ]; then
    fail "$nginx_conf includes neither conf.d/ nor sites-enabled/: the additive snippets would not be loaded (add an include by hand, root)"
  fi
  for f in "$nginx_dir"/conf.d/* "$nginx_dir"/sites-enabled/*; do
    if [ -f "$f" ] && [ -r "$f" ]; then nginx_files+=("$f"); fi
  done
  if [ "$split_mode" = 1 ]; then
    ok "$nginx_conf is readable (${#nginx_files[@]} config file(s) readable here); this plan adds nothing to nginx"
    if [ "$stream_preread" = 1 ]; then
      ok "the host's stream split: ${stream_listens[0]}"
    else
      fail "EXISTING_STREAM_SPLIT=yes, but no stream { server { listen $public_ip:443; ssl_preread on; } } is in $nginx_conf or $nginx_dir/modules-enabled/*.conf"
    fi
    case " $stream_upstreams" in
      *" 127.0.0.1:5349 "*) ok "the stream has an upstream to 127.0.0.1:5349 (LiveKit TURN/TLS, which this plan keeps listening there)" ;;
      *) warn "no stream upstream to 127.0.0.1:5349 was found: TURN/TLS on 443 would not reach LiveKit (stream upstreams seen: ${stream_upstreams:-none})" ;;
    esac
    wss_files="$(grep -lE "^[[:space:]]*server_name[[:space:]]+([^;]*[[:space:]])?${rtc_host//./\\.}[[:space:];]" "${nginx_files[@]}" 2> /dev/null || true)"
    if [ -n "$wss_files" ] && grep -qE 'proxy_pass[[:space:]]+http://127\.0\.0\.1:7880' $wss_files; then
      ok "nginx already serves $rtc_host and proxies it to 127.0.0.1:7880 (${wss_files%%$'\n'*}): wss exists, this plan adds none"
    else
      warn "no readable nginx server_name for $rtc_host proxies to 127.0.0.1:7880: this mode creates no wss (root: nginx -T)"
    fi
  else
    ok "$nginx_conf is readable; snippets go to $snippet_dir (${#nginx_files[@]} config file(s) readable here)"
    taken="$(grep -HnE "^[[:space:]]*server_name[[:space:]]+([^;]*[[:space:]])?($rtc_host|$turn_host)[[:space:];]" "${nginx_files[@]}" 2> /dev/null | grep -v 'rtc-syncgrowth-' || true)"
    if [ -n "$taken" ]; then
      warn "nginx already names ${rtc_host} or ${turn_host} in a server_name (nginx would warn about a conflicting name and use the first block):"
      sed 's/^/           /' <<< "$taken"
    else
      ok "no existing server_name for $rtc_host / $turn_host in the readable nginx config"
    fi
  fi
  existing_listen="$(grep -hoE 'listen[[:space:]]+[^;]*:443[^;]*' "${nginx_files[@]}" 2> /dev/null | sort -u | tr '\n' ';' || true)"
  [ -z "$existing_listen" ] || info "existing 443 listeners in the readable config: ${existing_listen%;}"
  if grep -qE '^[[:space:]]*stream[[:space:]]*\{' "${nginx_files[@]}" 2> /dev/null; then info "nginx already has a stream block"; fi
  if [ "$split_mode" = 0 ] && [ "${#stream_listens[@]}" -gt 0 ]; then info "nginx has a stream listener on 443: ${stream_listens[*]}"; fi
elif [ "$split_mode" = 1 ]; then
  warn "$nginx_conf is not readable by $user: the stream split and wss could not be verified (mode forced by EXISTING_STREAM_SPLIT=yes; root: nginx -T)"
else
  warn "$nginx_conf is not readable by $user: cannot see the existing sites; the plan assumes $snippet_dir is included (root: nginx -T)"
fi
if [ "$turn_on_443" = yes ]; then
  if have nginx && ! { nginx -V 2>&1 | grep -q -- '--with-stream'; } && ! ls "$nginx_dir"/modules-enabled/*stream* > /dev/null 2>&1; then
    fail "TURN_ON_443=yes needs the nginx stream module (apt: libnginx-mod-stream); neither the build nor modules-enabled has it"
  fi
fi

section "Certificates (read-only)"
if [ "$split_mode" = 1 ]; then
  renewal_dir="$(dirname "$le_live_dir")/renewal"
  if [ -r "$renewal_dir/$rtc_host.conf" ]; then
    ok "the existing certbot lineage of $rtc_host is $renewal_dir/$rtc_host.conf (kept as is: no second lineage, no new hook)"
  else
    info "$renewal_dir/$rtc_host.conf is not readable by $user (root-only?): the existing lineage of $rtc_host is assumed (root: certbot certificates)"
  fi
  hooks="$(grep -lF -- "$turn_cert_file" "$le_hook_dir"/* 2> /dev/null || true)"
  if [ -n "$hooks" ]; then
    ok "the deploy hook ${hooks%%$'\n'*} copies the renewed pair to $turn_cert_file (kept as is; the livekit step installs no hook)"
  else
    warn "no readable file in $le_hook_dir mentions $turn_cert_file: nothing may refresh LiveKit's copy of the certificate on renewal (root: ls $le_hook_dir)"
  fi
  if [ -r "$turn_cert_file" ] && [ -r "$turn_key_file" ]; then
    ok "the certificate pair $turn_cert_file / $turn_key_file exists"
  else
    info "the certificate pair $turn_cert_file / $turn_key_file is not readable by $user (root:livekit 0640): the livekit step checks it as root and stops if it is missing"
  fi
elif have certbot; then
  ok "certbot: $(certbot --version 2>&1 | head -n 1)"
else
  info "certbot is not installed: the certs step needs it (root: apt-get install certbot)"
fi
if have systemctl && [ "$(systemctl is-enabled certbot.timer 2> /dev/null || true)" = "enabled" ]; then ok "certbot.timer is enabled (renewal runs twice a day)"; else info "certbot.timer is not enabled or not visible"; fi

# ----------------------------------------------------------------------------------------------------- preconditions
section "Preconditions (read-only)"
resolve_a() {
  local host="$1" out=""
  if have dig; then
    out="$(dig +short +time=3 +tries=1 A "$host" 2> /dev/null | grep -E '^[0-9.]+$' || true)"
  elif have getent; then
    out="$(getent ahostsv4 "$host" 2> /dev/null | awk '{print $1}' | sort -u || true)"
  fi
  printf '%s' "$out"
}
dns_hosts=("$rtc_host")
if [ "$split_mode" = 0 ]; then dns_hosts+=("$turn_host"); fi
for host in "${dns_hosts[@]}"; do
  [ -n "$host" ] || continue
  answers="$(resolve_a "$host")"
  if [ -z "$answers" ]; then
    fail "DNS: $host does not resolve (a DNS-only A record -> $public_ip is needed; Cloudflare proxy must be off): card c"
  elif [ "$answers" = "$public_ip" ]; then
    ok "DNS: $host -> $public_ip"
  else
    fail "DNS: $host resolves to $(echo "$answers" | tr '\n' ' ')not $public_ip (a proxied Cloudflare record answers its own addresses: switch it to DNS only)"
  fi
done

if have ip; then
  if ip -o -4 addr show 2> /dev/null | grep -Eq "[[:space:]]${public_ip//./\\.}/"; then
    ok "PUBLIC_IP $public_ip is assigned to a local interface"
  else
    fail "PUBLIC_IP $public_ip is not assigned to any local interface (NAT'd address? LiveKit and nginx bind it)"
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
# holders PROTO(t|u) PORT BIND(any|ip) -> the listener addresses that would collide with a socket bound to BIND
holders() {
  local flag="$1" port="$2" bind="$3"
  listeners "$flag" | awk -v port="$port" -v bind="$bind" '
    $2 == port {
      wild = ($1 == "0.0.0.0" || $1 == "*" || $1 == "::")
      if (bind == "any" || wild || $1 == bind) print $1
    }' | sort -u | tr '\n' ' '
}
proto_name() { if [ "$1" = t ]; then echo tcp; else echo udp; fi; }
if ! have ss; then
  warn "ss not found: ports were not checked"
else
  # LiveKit's own ports: a holder is fine when livekit.service is active (they are its sockets and the plan restarts it);
  # anything else holding one is a conflict. Process names need root (ss -ltnp as root), so ownership is inferred, not read.
  check_lk_port() { # flag port bind label
    local who
    who="$(holders "$1" "$2" "$3")"
    if [ -z "$who" ]; then
      ok "port $2/$(proto_name "$1") free ($4)"
    elif [ "$lk_state" = "active" ]; then
      ok "port $2/$(proto_name "$1") held on ${who}(presumably $livekit_unit.service, active; $4): replaced in place"
    else
      fail "port $2/$(proto_name "$1") ($4) is already bound on: ${who}and $livekit_unit.service is not active, so it is another process"
    fi
  }
  check_lk_port t 7880 127.0.0.1 "signalling behind nginx"
  check_lk_port t 7881 any "ICE/TCP"
  check_lk_port u 7882 any "ICE/UDP mux"
  check_lk_port u 3478 "$public_ip" "TURN/UDP"
  if [ "$split_mode" = 1 ]; then
    check_lk_port t 5349 127.0.0.1 "TURN/TLS, the upstream of nginx's stream split"
  else
    check_lk_port t 5349 "$public_ip" "TURN/TLS"
  fi
  check_lk_port t 6789 127.0.0.1 "metrics"
  # nginx's ports are reused, never taken: 80 and PUBLIC_IP:443 stay with nginx.
  if [ "$split_mode" = 1 ]; then reuse_note="the existing stream split stays as it is; this plan adds nothing to nginx"; else reuse_note="reused, not taken; the plan only adds server blocks"; fi
  for spec in "80:any" "443:$public_ip"; do
    port="${spec%%:*}"
    who="$(holders t "$port" "${spec#*:}")"
    if [ -n "$who" ] && [ "$nginx_state" = "active" ]; then
      ok "port $port/tcp held on ${who}(nginx, active): $reuse_note"
    elif [ -n "$who" ]; then
      fail "port $port/tcp is held on ${who}but nginx is $nginx_state: another process owns it, the wss/ACME blocks cannot be served"
    else
      fail "nothing listens on $port/tcp: nginx ($nginx_state) must serve $rtc_host here"
    fi
  done
  others="$(listeners t | awk -v pub="$public_ip" '$2 == 443 && $1 != pub && $1 != "0.0.0.0" && $1 != "*" && $1 != "::" && $1 != "127.0.0.1" {print $1}' | sort -u | tr '\n' ' ')"
  [ -z "$others" ] || info "443/tcp is also held on ${others}(tailscaled, tailnet only): no collision"
  if [ "$turn_on_443" = yes ]; then
    who="$(holders t 8444 127.0.0.1)"
    if [ -n "$who" ]; then fail "port 8444/tcp (nginx http sites behind the stream split) is already bound on: $who"; else ok "port 8444/tcp free (nginx http sites behind the stream split)"; fi
  fi
fi

free_kib="$(df -Pk "$HOME" 2> /dev/null | awk 'NR==2 {print $4}' || true)"
if [ -z "$free_kib" ]; then
  warn "could not read free disk space"
elif [ "$free_kib" -lt 524288 ]; then
  fail "disk: only $((free_kib / 1024)) MiB free (need 512 MiB)"
else
  ok "disk: $((free_kib / 1024)) MiB free"
fi

if have timedatectl; then
  synced="$(timedatectl show -p NTPSynchronized --value 2> /dev/null || echo unknown)"
  if [ "$synced" = "yes" ]; then ok "clock is NTP-synchronised (ACME and JWT validity need it)"; else fail "clock is not NTP-synchronised (timedatectl: NTPSynchronized=$synced)"; fi
else
  warn "timedatectl not found: clock synchronisation not checked"
fi

# Resource budget: collector 4 CPUs / 4 GiB stays; the SFU's caps must fit in the rest of this host (no swap).
cpus="$(nproc 2> /dev/null || echo 0)"
mem_mib="$(awk '/MemTotal/ {printf "%d", $2/1024}' "$meminfo" 2> /dev/null || echo 0)"
want_cpu="${cpu_quota%\%}"
want_mem="${memory_max%[MG]}"
if [ "${memory_max: -1}" = "G" ] && [[ "$want_mem" =~ ^[0-9]+$ ]]; then want_mem=$((want_mem * 1024)); fi
if ! [[ "$want_cpu" =~ ^[0-9]+$ && "$want_mem" =~ ^[0-9]+$ ]]; then
  info "resource budget not checked: LIVEKIT_CPU_QUOTA / LIVEKIT_MEMORY_MAX are not valid (see above)"
elif [ "$cpus" -gt 0 ] && [ "$mem_mib" -gt 0 ]; then
  left_cpu=$((cpus * 100 - collector_cpu_pct))
  left_mem=$((mem_mib - collector_mem_mib - os_reserve_mib))
  if [ "$want_cpu" -gt "$left_cpu" ]; then
    fail "budget: LiveKit asks ${want_cpu}% CPU but $cpus vCPU minus the collector's ${collector_cpu_pct}% leaves ${left_cpu}%"
  elif [ "$want_mem" -gt "$left_mem" ]; then
    fail "budget: LiveKit asks ${want_mem} MiB but ${mem_mib} MiB minus the collector's ${collector_mem_mib} MiB and ${os_reserve_mib} MiB for the OS leaves ${left_mem} MiB"
  else
    ok "budget: $cpus vCPU / ${mem_mib} MiB, collector ${collector_cpu_pct}% / ${collector_mem_mib} MiB, LiveKit $cpu_quota / $memory_max (no swap), left for the OS: $((left_cpu - want_cpu))% CPU, $((left_mem - want_mem)) MiB"
  fi
else
  warn "could not read the CPU count or memory: the resource budget was not checked"
fi
if have ufw; then
  if ufw_out="$(ufw status 2> /dev/null)"; then info "ufw: $(echo "$ufw_out" | head -n 1)"; else info "ufw: status not readable without root (card b lists where to read it)"; fi
fi

# --------------------------------------------------------------------------------------------- rendering and plan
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

turn_proxy_block=""
if [ "$turn_on_443" = yes ] && [ "$split_mode" = 0 ]; then
  turn_proxy_block="  # TURN_ON_443=yes: nginx hands TLS to this port with a PROXY v2 header and nothing else may use it; a direct connection to 5349
  # has no header and is closed before TURN reads a byte.
  proxy_protocol: true
  proxy_protocol_trusted_cidrs:
    - ${public_ip}/32"
fi
# Own listener of TURN. Normally only the public address; in the existing stream split mode nginx's stream reaches it on 127.0.0.1:5349,
# so it must not be restricted (LiveKit then listens on every address, as the existing service does today).
turn_bind_block=""
if [ "$split_mode" = 0 ]; then
  turn_bind_block="  bind_addresses:
    - ${public_ip}"
fi
declare -A subst=(
  [RTC_HOST]="$rtc_host" [TURN_HOST]="$turn_host" [PUBLIC_IP]="$public_ip" [ACME_EMAIL]="$acme_email" [ACME_CA]="$acme_ca"
  [ACME_WEBROOT]="$acme_webroot" [LETSENCRYPT_LIVE_DIR]="$le_live_dir" [LETSENCRYPT_HOOK_DIR]="$le_hook_dir"
  [NGINX_DIR]="$nginx_dir" [NGINX_SNIPPET_DIR]="$snippet_dir" [SYSTEMD_DIR]="$systemd_dir"
  [LIVEKIT_UNIT]="$livekit_unit" [LIVEKIT_USER]="$lk_user" [LIVEKIT_CONF_DIR]="$livekit_conf_dir" [LIVEKIT_CONFIG]="$lk_config"
  [LIVEKIT_CPU_QUOTA]="$cpu_quota" [LIVEKIT_MEMORY_MAX]="$memory_max"
  [TURN_CERT_FILE]="$turn_cert_file" [TURN_KEY_FILE]="$turn_key_file" [SPLIT_MODE]="$([ "$split_mode" = 1 ] && echo yes || echo no)"
)
# Multi-line values: an empty one removes its whole placeholder line.
declare -A blocks=([TURN_PROXY_BLOCK]="$turn_proxy_block" [TURN_BIND_BLOCK]="$turn_bind_block")
render() { # template outfile
  local content var ph
  content="$(cat "$1")"
  for var in "${!blocks[@]}"; do
    ph='${'"$var"'}'
    if [ -z "${blocks[$var]}" ]; then content="${content//"$ph"$'\n'/}"; else content="${content//"$ph"/${blocks[$var]}}"; fi
  done
  for var in "${!subst[@]}"; do content="${content//\$\{$var\}/${subst[$var]}}"; done
  if grep -Eq '\$\{[A-Z_]+\}' <<< "$content"; then
    echo "install.sh: unreplaced placeholder left in $1" >&2
    return 1
  fi
  printf '%s\n' "$content" > "$2"
}

bundle="$stage/bundle"
mkdir -p "$bundle"
render_ok=1
render "$here/livekit.yaml.tmpl" "$bundle/livekit.yaml" || render_ok=0
render "$here/systemd/livekit-syncrecord.conf.tmpl" "$bundle/livekit-syncrecord.conf" || render_ok=0
if [ "$split_mode" = 0 ]; then
  render "$here/nginx/rtc-acme.conf.tmpl" "$bundle/nginx-acme.conf" || render_ok=0
  render "$here/nginx/rtc-wss.conf.tmpl" "$bundle/nginx-wss.conf" || render_ok=0
  render "$here/hooks/deploy-hook-rtc.sh.tmpl" "$bundle/deploy-hook-rtc.sh" || render_ok=0
  render "$here/hooks/deploy-hook-turn.sh.tmpl" "$bundle/deploy-hook-turn.sh" || render_ok=0
fi
render "$here/root-steps.sh.tmpl" "$bundle/root-steps.sh" || render_ok=0
if [ "$turn_on_443" = yes ] && [ "$split_mode" = 0 ]; then render "$here/nginx/stream-turn443.conf.tmpl" "$bundle/nginx-stream-turn443.conf" || render_ok=0; fi
printf 'LIVEKIT_KEYS="%s: %s"\n' "$api_key" "$api_secret" > "$bundle/livekit.env"
chmod 600 "$bundle/livekit.env"
chmod 755 "$bundle/root-steps.sh"
if [ "$split_mode" = 0 ]; then chmod 755 "$bundle/deploy-hook-rtc.sh" "$bundle/deploy-hook-turn.sh"; fi
if [ "$render_ok" = 0 ]; then fail "rendering failed"; fi
for f in "$bundle"/*.sh; do
  bash -n "$f" 2> "$stage/syntax.err" || { fail "rendered ${f##*/} is not valid bash: $(head -n 1 "$stage/syntax.err")"; }
done
# CONFLICT: this plan must never add a listener on an address an existing nginx stream already holds. A stream listener on PUBLIC_IP:443 next to
# an http `listen PUBLIC_IP:443` (or a second stream listener there) passes `nginx -t` and then fails on reload: bind() ... Address already in use.
if [ "${#stream_listens[@]}" -gt 0 ]; then
  for f in "$bundle"/nginx-*.conf; do
    [ -f "$f" ] || continue
    if grep -Eq "^[[:space:]]*listen[[:space:]]+${public_ip//./\\.}:443([[:space:];]|\$)" "$f"; then
      what="an http listener"
      if [ "${f##*/}" = nginx-stream-turn443.conf ]; then what="a second stream listener"; fi
      fail "CONFLICT: this plan would add ${f##*/} with 'listen $public_ip:443' ($what), but nginx already has a stream listener on that address (${stream_listens[0]}); nginx -t would pass and the reload would fail with bind() Address already in use. Use the existing stream split mode (EXISTING_STREAM_SPLIT=auto or yes), which adds nothing to nginx"
    fi
  done
fi

# Where each bundle file ends up on the host, and whether the secret-bearing ones may be shown.
declare -A target=(
  [livekit.yaml]="$lk_config"
  [livekit.env]="$livekit_conf_dir/livekit.env"
  [livekit-syncrecord.conf]="$systemd_dir/$livekit_unit.service.d/50-syncrecord.conf"
  [nginx-acme.conf]="$snippet_dir/rtc-syncgrowth-acme.conf"
  [nginx-wss.conf]="$snippet_dir/rtc-syncgrowth-wss.conf"
  [deploy-hook-rtc.sh]="$le_hook_dir/syncrecord-rtc.sh"
  [deploy-hook-turn.sh]="$le_hook_dir/syncrecord-turn.sh"
)
secret_file=livekit.env

echo "  rendered bundle (written to $dir/bundle on --apply; none of it is installed anywhere by this script):"
changed=()
for f in livekit.yaml livekit.env livekit-syncrecord.conf nginx-acme.conf nginx-wss.conf nginx-stream-turn443.conf deploy-hook-rtc.sh deploy-hook-turn.sh root-steps.sh; do
  [ -f "$bundle/$f" ] || continue
  if [ ! -f "$dir/bundle/$f" ]; then
    info "would create $dir/bundle/$f"
    changed+=("$f")
  elif cmp -s "$bundle/$f" "$dir/bundle/$f"; then
    ok "bundle/$f unchanged"
  else
    info "would change $dir/bundle/$f:"
    if [ "$f" = "$secret_file" ]; then echo "        (holds the API secret: content not shown)"; else diff -u --label "current/$f" --label "planned/$f" "$dir/bundle/$f" "$bundle/$f" | sed 's/^/        /' || true; fi
    changed+=("$f")
  fi
done

echo
echo "  what each file would do on the host (read-only comparison with what is installed now):"
host_files="livekit.yaml livekit.env livekit-syncrecord.conf"
if [ "$split_mode" = 0 ]; then host_files+=" nginx-acme.conf nginx-wss.conf deploy-hook-rtc.sh deploy-hook-turn.sh"; fi
for f in $host_files; do
  dest="${target[$f]}"
  parent="$(dirname "$dest")"
  if [ -f "$dest" ] && [ -r "$dest" ]; then
    if cmp -s "$bundle/$f" "$dest"; then
      ok "$dest: identical to the plan"
    elif [ "$f" = "$secret_file" ]; then
      info "$dest: exists and differs (holds the API secret: content not shown)"
    else
      info "$dest: exists and differs from the plan:"
      diff -u --label "installed/$f" --label "planned/$f" "$dest" "$bundle/$f" | sed 's/^/        /' || true
    fi
  elif [ -e "$dest" ]; then
    info "$dest: exists but is not readable by $user: it will be replaced as a whole"
  elif [ -d "$parent" ] && [ -x "$parent" ]; then
    info "$dest: not present: would be created"
  else
    info "$dest: its directory is not readable by $user: present or not is unknown, the root step creates or replaces it"
  fi
done
if [ "$turn_on_443" = yes ]; then info "nginx-stream-turn443.conf: only rendered, never installed by root-steps.sh; by hand to $nginx_dir/modules-enabled/60-syncrecord-turn443.conf (MANUAL, together with the listener edits of every existing 443 site)"; fi

# --------------------------------------------------------------------------------------------------- root steps
section "ROOT STEPS (never executed by this script; a human with a root shell runs them, each after its card)"
step_cmd() { printf 'bash %s/bundle/root-steps.sh --run %s' "$dir" "$1"; }
if [ "$split_mode" = 1 ]; then
  cat << EOF
  1. Nothing to do for DNS, certificates, nginx or ACME: this host already has wss for $rtc_host, its certificate (the deploy hook keeps
       $turn_cert_file fresh) and the 443 stream split. root-steps.sh refuses the steps acme, certs and wss in this mode.
  2. $(step_cmd livekit)
       stops if $turn_cert_file or $turn_key_file is missing; replaces $lk_config (copy kept as ${lk_config##*/}.pre-syncrecord), adds
       $livekit_conf_dir/livekit.env (API keys) and the limits drop-in ($cpu_quota CPU, $memory_max memory, no swap); restarts $livekit_unit
       once (active calls drop for seconds); health: 127.0.0.1:7880 answers OK and 127.0.0.1:5349 completes a TLS handshake;
       automatic restore of the previous files on failure.
  3. bash $dir/bundle/root-steps.sh check
       read-only, any time: the same health facts of the running service (and the certificate pair).
  4. Print first, run second: every command above without --run only prints what it would change.
  U. Firewall (card b): this script cannot read ufw or the OVH edge (root / OVH panel). Needed reachable from the internet:
       80/tcp 443/tcp (existing, nginx), 7881/tcp, 7882/udp, 3478/udp. 5349/tcp is only the internal upstream of nginx's stream split
       (127.0.0.1) and is not needed from outside. Read: root 'ufw status verbose', OVH panel > IP > Firewall. No change is made here.
EOF
else
  cat << EOF
  1. DNS (not root; card c): DNS-only A record $turn_host -> $public_ip (and keep $rtc_host -> $public_ip).
  2. Certificates tool (card c): $(if have certbot; then echo "certbot is installed: nothing to do"; else echo "apt-get install -y certbot"; fi)
  3. $(step_cmd acme)
       ACME block for both names on port 80 (additive server block) + webroot $acme_webroot; nginx -t, reload; failing test puts the file back.
  4. $(step_cmd certs)
       certbot certonly for $rtc_host and $turn_host (webroot) + renewal hooks (nginx reload; copy $turn_host to $livekit_conf_dir/tls/turn and restart LiveKit).
  5. $(step_cmd livekit)
       replaces $lk_config (copy kept as ${lk_config##*/}.pre-syncrecord), adds $livekit_conf_dir/livekit.env (API keys) and the limits drop-in
       ($cpu_quota CPU, $memory_max memory, no swap); restarts $livekit_unit (active calls drop for seconds); health check, automatic restore on failure.
  6. $(step_cmd wss)
       additive 443 server block for $rtc_host -> 127.0.0.1:7880 on $public_ip:443 next to the existing sites; nginx -t, reload; failing test puts the file back.
  7. Print first, run second: every command above without --run only prints what it would change.
  U. Firewall (card b): this script cannot read ufw or the OVH edge (root / OVH panel). Needed reachable from the internet:
       80/tcp 443/tcp (existing, nginx), 7881/tcp, 7882/udp, 3478/udp, 5349/tcp. Read: root 'ufw status verbose', OVH panel > IP > Firewall. No change is made here.
EOF
fi
if [ "$turn_on_443" = yes ]; then
  echo "  O. Optional 443 split (TURN_ON_443=yes): NOT part of root-steps.sh. See docs/livekit-server.md, 'Optional: TURN/TLS on 443'; it moves every existing 443 listener of nginx."
fi
echo "  commands --apply would run (as $user): write $dir/.env, $dir/bundle/* (no sudo, no service touched)"

# ------------------------------------------------------------------------------------------------------------ apply
if [ "$apply" = 0 ]; then
  section "Dry run only"
  echo "  nothing was changed. $fails failed check(s), $warns warning(s). Re-run with --apply when the checks pass."
  [ "$fails" -eq 0 ] && exit 0 || exit 1
fi

section "Apply"
mkdir -p "$dir"
# The one write that precedes the checks: .env with the generated key pair, so that a human can fill in ACME_EMAIL.
if [ ! -f "$env_file" ] || [ "$generate_keys" = 1 ]; then
  install -m 600 "$new_env" "$env_file"
  ok "wrote $env_file (mode 0600; the API key pair is not shown, read it there)"
fi
if [ "$fails" -gt 0 ]; then
  echo "  blocked: $fails failed check(s). Fix them (settings live in $env_file) and re-run; nothing else was changed." >&2
  exit 1
fi
mkdir -p "$dir/bundle"
chmod 700 "$dir/bundle"
for f in "${changed[@]:-}"; do
  [ -n "$f" ] || continue
  if [ "$f" = "$secret_file" ]; then install -m 600 "$bundle/$f" "$dir/bundle/$f"; else install -m "$(stat -c %a "$bundle/$f")" "$bundle/$f" "$dir/bundle/$f"; fi
  ok "wrote $dir/bundle/$f"
done
[ "${#changed[@]}" -gt 0 ] || ok "bundle already up to date: nothing written"
echo
echo "  prepared. Nothing on the host was touched. Next: the decision cards (docs/livekit-server.md), then the root steps above, in order."

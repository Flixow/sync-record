#!/usr/bin/env bash
# Local test of deploy/livekit without root, a network or the OVH host (npm run test:deploy).
#
# 1. install.sh planner against a SIMULATED existing host: fake `ss`, `ip`, `dig` answer from fixtures/preflight-existing-host.txt (the
#    real preflight output: native livekit.service, nginx on 80 and 141.94.31.211:443, tailscaled on the tailnet 443), fake
#    `systemctl`, `nginx`, `livekit-server`, `df`, `timedatectl`, `nproc`, `sudo` on an isolated PATH. Asserts that the plan names the
#    existing service, the held ports and every conflict, changes nothing in a dry run, repeats itself exactly, never prints a secret.
# 2. root-steps.sh (the human's script) in a sandbox as a pretend root: steps create the right files, a second run changes and restarts
#    nothing, a failing `nginx -t` puts the files back and reloads nothing, an unhealthy LiveKit is rolled back.
# 3. The rendered files: livekit.yaml (ports, certificate paths, no secret), the nginx snippets (structure, and `nginx -t` in a
#    throw-away prefix with a local nginx or the local nginx docker image; otherwise a stated skip), the systemd drop-in.
# 4. preflight-readonly.sh, proof.sh failure path, probe helpers (node --test), proof.sh against the real livekit-server on loopback.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lk="$(cd "$here/.." && pwd)"
repo="$(cd "$lk/../.." && pwd)"
fixtures="$here/fixtures"
work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT

passed=0
failed=0
skipped=0
check() { # label condition-result(0/1)
  if [ "$2" = 0 ]; then passed=$((passed + 1)); printf '  ok   %s\n' "$1"; else failed=$((failed + 1)); printf '  FAIL %s\n' "$1"; fi
}
expect() { # label command...: the command succeeding is a pass
  local label="$1"
  shift
  if "$@"; then check "$label" 0; else check "$label" 1; fi
}
expect_not() { # label command...: the command failing is a pass
  local label="$1"
  shift
  if "$@"; then check "$label" 1; else check "$label" 0; fi
}
skip() { skipped=$((skipped + 1)); printf '  skip %s\n' "$*"; }
has() { grep -qF -- "$2" <<< "$1"; }
assert_has() { expect "$1" has "$2" "$3"; }
assert_lacks() { if has "$2" "$3"; then check "$1" 1; else check "$1" 0; fi; }
assert_rc() { expect "$1 (exit $2, want $3)" [ "$2" = "$3" ]; }

# ------------------------------------------------------------------------------------------------ isolated PATH
real="$work/real"
shims="$work/shims"
root_shims="$work/root-shims"
mkdir -p "$real" "$shims" "$root_shims" "$work/bin"
for tool in bash sh awk sed grep cat cp mv mkdir mktemp stat diff cmp date sort tr tail head cut seq timeout dirname basename wc rm printf uname tee env true false test ls chmod readlink hostname sleep uniq xargs find sha256sum touch install; do
  path="$(command -v "$tool" 2> /dev/null || true)"
  if [ -n "$path" ] && [ "${path:0:1}" = "/" ]; then ln -sf "$path" "$real/$tool"; fi
done

shim() { # dir name  (body on stdin)
  { echo '#!/usr/bin/env bash'; cat; } > "$1/$2"
  chmod +x "$1/$2"
}
export FIXTURE="$fixtures/preflight-existing-host.txt"
section_of() { # header-prefix: the lines of a preflight section, up to the blank line
  echo "awk -v h='$1' 'index(\$0, h) == 1 {f=1; next} f && /^\$/ {exit} f' \"\$FIXTURE\""
}
shim "$shims" id << 'EOF'
case "$1" in
  -u) if [ -n "${FAKE_UID:-}" ]; then echo "$FAKE_UID"; else /usr/bin/id -u; fi ;;
  -gn) echo "${2:-livekit}" ;;
  *) /usr/bin/id "$@" ;;
esac
EOF
shim "$shims" sudo << 'EOF'
echo "sudo $*" >> "$FAKE_LOG/sudo.log"; exit 1
EOF
shim "$shims" sleep << 'EOF'
exit 0
EOF
shim "$shims" nproc << 'EOF'
echo 6
EOF
shim "$shims" ss << 'EOF'
# ss -H -ltn / -lun: the listeners of the real preflight (fixture) plus FAKE_STATE/ss-t, ss-u
proto=t
[ "$2" = "-lun" ] && proto=u
awk -v p="$proto" '/^== ss -ltnup/ {f=1; next} f && /^$/ {exit} f && $1 != "Netid" { if ((p == "t" && $1 == "tcp") || (p == "u" && $1 == "udp")) { $1 = ""; sub(/^ +/, ""); print } }' "$FIXTURE"
cat "$FAKE_STATE/ss-$proto" 2> /dev/null || true
EOF
{ echo '#!/usr/bin/env bash'; echo "$(section_of '== ip -o -4 addr show')"; } > "$shims/ip"
chmod +x "$shims/ip"
shim "$shims" dig << 'EOF'
host="${@: -1}"
if [ -f "$FAKE_STATE/dns" ]; then
  awk -v h="$host" '$1 == h {print $2}' "$FAKE_STATE/dns"
else
  awk -v h="$host" '/^== dns/ {f=1; next} f && $1 == h && $2 == "->" && NF >= 3 {print $3}' "$FIXTURE"
fi
EOF
shim "$shims" df << 'EOF'
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000 1000 %s 1%% /\n' "${FAKE_DF_KIB:-50000000}"
EOF
shim "$shims" timedatectl << 'EOF'
echo "${FAKE_NTP:-yes}"
EOF
shim "$shims" systemctl << 'EOF'
case "$*" in
  "cat ${FAKE_UNIT_NAME:-livekit}") [ "${FAKE_NO_UNIT:-0}" = 1 ] && exit 1; cat "${FAKE_UNIT:-$FIXTURES/livekit.service}" ;;
  "is-active livekit") echo "${FAKE_LK_STATE:-active}"; [ "${FAKE_LK_STATE:-active}" = active ] ;;
  "is-active --quiet livekit") [ "${FAKE_LK_STATE:-active}" = active ] ;;
  "is-active nginx") echo "${FAKE_NGINX_STATE:-active}"; [ "${FAKE_NGINX_STATE:-active}" = active ] ;;
  "is-enabled certbot.timer") echo disabled; exit 1 ;;
  "daemon-reload" | "reload nginx" | "restart livekit") echo "systemctl $*" >> "$FAKE_LOG/systemctl.log" ;;
  show*) exit 0 ;;
  *) exit 1 ;;
esac
EOF
shim "$shims" nginx << 'EOF'
case "$1" in
  -v) echo "nginx version: nginx/1.28.0 (Ubuntu)" >&2 ;;
  -V) printf 'nginx version: nginx/1.28.0 (Ubuntu)\nconfigure arguments: --with-http_ssl_module --with-stream=dynamic --modules-path=/usr/lib/nginx/modules\n' >&2 ;;
  -t) echo "nginx -t" >> "$FAKE_LOG/nginx.log"; exit "${FAKE_NGINX_T_RC:-0}" ;;
esac
EOF
shim "$shims" curl << 'EOF'
echo "curl $*" >> "$FAKE_LOG/curl.log"; printf '%s' "${FAKE_CURL_BODY:-OK}"
EOF
shim "$shims" openssl << 'EOF'
case "$1" in
  rand) n="$3"; for _ in $(seq 1 "$n"); do printf 'ab'; done ;;
  s_client) echo "openssl $*" >> "$FAKE_LOG/openssl.log"; [ "${FAKE_TLS_5349:-up}" = up ] && echo '-----BEGIN CERTIFICATE-----'; exit 0 ;;
esac
EOF
shim "$work/bin" livekit-server << 'EOF'
echo "livekit-server version ${FAKE_LK_VERSION:-1.13.11}"
EOF
# only the pretend-root runs (root-steps.sh) may see these
shim "$root_shims" install << 'EOF'
# the real install(1) minus -o/-g: the test is not root and has no livekit user
args=()
while [ $# -gt 0 ]; do
  case "$1" in -o | -g) shift ;; *) args+=("$1") ;; esac
  shift
done
exec /usr/bin/install "${args[@]}"
EOF
shim "$root_shims" certbot << 'EOF'
echo "certbot $*" >> "$FAKE_LOG/certbot.log"
name=""
while [ $# -gt 0 ]; do [ "$1" = "--cert-name" ] && name="$2"; shift; done
mkdir -p "$LETSENCRYPT_LIVE_DIR/$name"
printf 'CERT %s\n' "$name" > "$LETSENCRYPT_LIVE_DIR/$name/fullchain.pem"
printf 'KEY %s\n' "$name" > "$LETSENCRYPT_LIVE_DIR/$name/privkey.pem"
EOF

# --------------------------------------------------------------------------------------------------- scenario setup
scenario() { # name -> sets the world: the existing OVH host in a sandbox
  s="$work/$1"
  mkdir -p "$s/state" "$work/logs/$1" "$s/install" "$s/etc/livekit" "$s/www" "$s/le/hooks" "$s/le/live"
  cp -r "$fixtures/nginx" "$s/nginx"
  printf 'MemTotal:       11951104 kB\n' > "$s/meminfo"
  export FAKE_STATE="$s/state" FAKE_LOG="$work/logs/$1" INSTALL="$s/install" FIXTURES="$fixtures"
  export NGINX_DIR="$s/nginx" LIVEKIT_CONF_DIR="$s/etc/livekit" SYSTEMD_DIR="$s/etc/systemd" ACME_WEBROOT="$s/www"
  export LETSENCRYPT_LIVE_DIR="$s/le/live" LETSENCRYPT_HOOK_DIR="$s/le/hooks" LIVEKIT_MEMINFO="$s/meminfo" LIVEKIT_BIN="$work/bin/livekit-server"
  unset FAKE_UID FAKE_DF_KIB FAKE_NTP FAKE_LK_STATE FAKE_NGINX_STATE FAKE_NGINX_T_RC FAKE_NO_UNIT FAKE_LK_VERSION FAKE_CURL_BODY FAKE_TLS_5349
  # the unit of the existing service, with its config path inside the sandbox
  sed "s|/etc/livekit|$LIVEKIT_CONF_DIR|g" "$fixtures/livekit.service" > "$s/unit"
  export FAKE_UNIT="$s/unit"
}
configure() { # a configured env: the one thing Daniel supplies, the turn DNS record and the key pair
  install -m 600 "$lk/.env.example" "$INSTALL/.env"
  set_env ACME_EMAIL ops@syncgrowth.pl
  set_env LIVEKIT_API_KEY srk0123456789abcdef
  set_env LIVEKIT_API_SECRET 0123456789abcdef0123456789abcdef
  printf 'rtc.syncgrowth.pl 141.94.31.211\nturn.rtc.syncgrowth.pl 141.94.31.211\n' > "$FAKE_STATE/dns"
}
run_install() { # args...
  out="$(PATH="$shims:$real" bash "$lk/install.sh" --dir "$INSTALL" "$@" 2>&1)"
  rc=$?
}
run_root() { # args...: root-steps.sh as a pretend root
  out="$(PATH="$root_shims:$shims:$real" FAKE_UID=0 bash "$INSTALL/bundle/root-steps.sh" "$@" 2>&1)"
  rc=$?
}
tree_hash() { (cd "$1" && find . -type f -exec sha256sum {} + 2> /dev/null | sort | sha256sum); }
set_env() { sed -i "s|^$1=.*|$1=$2|" "$INSTALL/.env"; }
count() { grep -c -- "$2" "$1" 2> /dev/null || true; }

# ----------------------------------------------------------------------------------------------------------- tests
echo "install.sh on the existing host (fixture: the real preflight of 2026-11-29)"

scenario untouched
run_install
assert_rc "dry run with the untouched .env.example fails on what is missing" "$rc" 1
assert_has "the plan finds the native livekit.service and its state" "$out" "livekit.service is active, user livekit, reads its config from $LIVEKIT_CONF_DIR/livekit.yaml"
assert_has "it says the service is replaced in place, not reinstalled" "$out" "replaced in place (config + drop-in + restart), not reinstalled"
assert_has "it reads the installed LiveKit version" "$out" "livekit-server 1.13.11 (the tested version)"
assert_has "the unreadable /etc/livekit config is named as unknown and replaced whole" "$out" "is not readable by"
assert_has "it finds nginx" "$out" "nginx version: nginx/1.28.0"
assert_has "it reads the readable nginx config and picks the include dir" "$out" "snippets go to $s/nginx/conf.d"
assert_has "signalling 7880 is reported as the existing service's" "$out" "port 7880/tcp held on 127.0.0.1 (presumably livekit.service, active"
assert_has "7881/tcp is reported as the existing service's" "$out" "port 7881/tcp held on"
assert_has "7882/udp is reported as the existing service's" "$out" "port 7882/udp held on"
assert_has "3478/udp is reported as the existing service's" "$out" "port 3478/udp held on"
assert_has "5349/tcp is reported as the existing service's" "$out" "port 5349/tcp held on"
assert_has "443 stays with nginx and is not taken" "$out" "port 443/tcp held on 141.94.31.211 (nginx, active): reused, not taken"
assert_has "80 stays with nginx and is not taken" "$out" "port 80/tcp held on"
assert_has "tailscaled's tailnet 443 is reported as no collision" "$out" "no collision"
assert_has "the missing turn DNS record is the DNS card" "$out" "DNS: turn.rtc.syncgrowth.pl does not resolve"
assert_has "rtc DNS passes" "$out" "DNS: rtc.syncgrowth.pl -> 141.94.31.211"
assert_has "the ACME placeholder is named" "$out" "ACME_EMAIL is still a placeholder"
assert_has "the budget is checked against the collector's 4 CPUs / 4 GiB" "$out" "budget: 6 vCPU / 11671 MiB, collector 400% / 4096 MiB, LiveKit 200% / 1G (no swap)"
assert_has "root steps are listed in order: acme" "$out" "root-steps.sh --run acme"
assert_has "root steps are listed in order: certs" "$out" "root-steps.sh --run certs"
assert_has "root steps are listed in order: livekit" "$out" "root-steps.sh --run livekit"
assert_has "root steps are listed in order: wss" "$out" "root-steps.sh --run wss"
assert_has "the firewall card names the ports and where to read the state" "$out" "7881/tcp, 7882/udp, 3478/udp, 5349/tcp"
assert_has "the firewall card says what cannot be read without root" "$out" "ufw status verbose"
assert_has "dry run is labelled as a dry run" "$out" "Dry run only"
assert_lacks "nothing mentions Caddy any more" "$out" "Caddy"
assert_lacks "no unreplaced placeholder" "$out" "unreplaced placeholder"
expect "the dry run created nothing in the setup dir" [ -z "$(ls -A "$INSTALL")" ]
expect "sudo was never called" [ ! -e "$FAKE_LOG/sudo.log" ]
first="$out"
run_install
expect "a second dry run prints exactly the same plan" [ "$out" = "$first" ]

scenario healthy
configure
run_install
assert_rc "dry run on the healthy, configured existing host passes" "$rc" 0
assert_has "it reports zero failed checks" "$out" "0 failed check(s)"
assert_has "it says what would be created in the bundle" "$out" "would create $INSTALL/bundle/livekit.yaml"
assert_has "it compares with the installed nginx files (not present yet)" "$out" "rtc-syncgrowth-wss.conf: not present: would be created"
assert_has "a livekit.yaml that is not there yet would be created" "$out" "livekit.yaml: not present: would be created"
assert_lacks "the key pair is never printed" "$out" "0123456789abcdef0123456789abcdef"
assert_lacks "the key is never printed" "$out" "srk0123456789abcdef"
expect "the dry run wrote nothing but what the fixture had" [ "$(ls -A "$INSTALL")" = ".env" ]

scenario rootonly
configure
rmdir "$LIVEKIT_CONF_DIR"
run_install
assert_has "a config dir this user cannot enter is reported as unknown, not as absent" "$out" "livekit.yaml: its directory is not readable"

scenario nolk
configure
export FAKE_NO_UNIT=1
run_install
assert_has "no livekit.service is a failure with the way out" "$out" "no systemd unit 'livekit' is readable"
assert_rc "no livekit.service fails the dry run" "$rc" 1

scenario lkdown
configure
export FAKE_LK_STATE=inactive
run_install
assert_has "ports held while livekit.service is not active are another process" "$out" "and livekit.service is not active, so it is another process"
assert_rc "a foreign holder of a LiveKit port fails" "$rc" 1

scenario nginxdown
configure
export FAKE_NGINX_STATE=inactive
run_install
assert_has "443 held while nginx is not active is a conflict" "$out" "port 443/tcp is held on 141.94.31.211 but nginx is inactive"
assert_rc "an inactive nginx fails" "$rc" 1

scenario no443
configure
: > "$FAKE_STATE/ss-t"
# the real fixture has nginx on 443; simulate a host where nothing serves 80/443 by pointing at an empty fixture
cp "$FIXTURE" "$work/preflight-no-web.txt"
sed -i '/:443 /d; /0.0.0.0:80 /d' "$work/preflight-no-web.txt"
FIXTURE="$work/preflight-no-web.txt" run_install
assert_has "nothing on 443 is reported" "$out" "nothing listens on 443/tcp"
assert_has "nothing on 80 is reported" "$out" "nothing listens on 80/tcp"

scenario unitkeys
configure
sed 's|^ExecStart=.*|ExecStart=/usr/local/bin/livekit-server --config /opt/lk/other.yaml --keys topkey: topsecretvalue|' "$fixtures/livekit.service" > "$s/unit"
export FAKE_UNIT="$s/unit"
run_install
assert_has "a unit that passes keys itself is warned about" "$out" "the unit itself passes the API keys"
assert_lacks "the keys of the unit are never printed" "$out" "topsecretvalue"
assert_has "the config path comes from the unit" "$out" "reads its config from /opt/lk/other.yaml"
assert_has "the root steps target the config the unit reads" "$out" "replaces /opt/lk/other.yaml"

scenario noconfigflag
configure
sed 's|^ExecStart=.*|ExecStart=/usr/local/bin/livekit-server|' "$fixtures/livekit.service" > "$s/unit"
export FAKE_UNIT="$s/unit"
run_install
assert_has "an ExecStart without --config is a warning, not a guess" "$out" "ExecStart of livekit.service has no --config"

scenario oldversion
configure
export FAKE_LK_VERSION=1.9.0
run_install
assert_has "a different installed version is warned about" "$out" "installed LiveKit is 1.9.0, the version tested here is 1.13.11"

scenario taken
configure
printf 'server {\n    listen 80;\n    server_name rtc.syncgrowth.pl;\n}\n' > "$s/nginx/conf.d/old-rtc.conf"
run_install
assert_has "an existing server_name for the rtc host is reported with its file" "$out" "nginx already names rtc.syncgrowth.pl"
assert_has "the file is named" "$out" "old-rtc.conf"

scenario noinclude
configure
printf 'user www-data;\nevents {}\nhttp { }\n' > "$s/nginx/nginx.conf"
run_install
assert_has "an nginx.conf without conf.d/sites-enabled include cannot load the snippets" "$out" "includes neither conf.d/ nor sites-enabled/"

scenario sitesonly
configure
sed -i '/conf.d/d' "$s/nginx/nginx.conf"
run_install
assert_has "sites-enabled is used when conf.d is not included" "$out" "snippets go to $s/nginx/sites-enabled"

scenario installed
configure
run_install --apply
assert_rc "apply on the existing host succeeds" "$rc" 0
cp "$INSTALL/bundle/nginx-wss.conf" "$s/nginx/conf.d/rtc-syncgrowth-wss.conf"
printf 'server { listen 80; server_name rtc.syncgrowth.pl turn.rtc.syncgrowth.pl; }\n' > "$s/nginx/conf.d/rtc-syncgrowth-acme.conf"
run_install
assert_has "an installed snippet identical to the plan is recognised" "$out" "rtc-syncgrowth-wss.conf: identical to the plan"
assert_has "an installed snippet that differs shows the diff" "$out" "rtc-syncgrowth-acme.conf: exists and differs from the plan"
assert_lacks "our own installed snippets are not reported as foreign server_name conflicts" "$out" "nginx already names"

scenario budget
configure
set_env LIVEKIT_CPU_QUOTA 300%
run_install
assert_has "a CPU cap that does not fit next to the collector fails" "$out" "LiveKit asks 300% CPU but 6 vCPU minus the collector's 400% leaves 200%"
set_env LIVEKIT_CPU_QUOTA 200%
set_env LIVEKIT_MEMORY_MAX 9G
run_install
assert_has "a memory cap that does not fit fails" "$out" "LiveKit asks 9216 MiB"
set_env LIVEKIT_MEMORY_MAX lots
run_install
assert_has "a bad memory value is a settings failure" "$out" "LIVEKIT_MEMORY_MAX must look like"

scenario dnsbad
configure
printf 'rtc.syncgrowth.pl 104.21.0.1\nturn.rtc.syncgrowth.pl 104.21.0.2\n' > "$FAKE_STATE/dns"
run_install
assert_rc "wrong DNS fails the dry run" "$rc" 1
assert_has "wrong DNS names the proxied record" "$out" "resolves to 104.21.0.1"
assert_has "wrong DNS says to switch the record to DNS only" "$out" "DNS only"

scenario samehost
configure
set_env TURN_HOST rtc.syncgrowth.pl
run_install
assert_has "the same name for both hosts is refused" "$out" "RTC_HOST and TURN_HOST are the same name"

scenario hostile
configure
set_env ACME_EMAIL 'x$(touch pwned)@syncgrowth.pl'
run_install
assert_has "a shell-active ACME email is refused (it is rendered into the root script)" "$out" "ACME_EMAIL is still a placeholder"
assert_rc "and it blocks apply" "$rc" 1
run_install --apply
expect "nothing was rendered for it" [ ! -e "$INSTALL/bundle" ]

scenario root
export FAKE_UID=0
run_install
assert_rc "root is refused" "$rc" 2
assert_has "root refusal explains why" "$out" "refusing to run as root"

scenario clock
configure
export FAKE_NTP=no
run_install
assert_has "an unsynchronised clock fails" "$out" "clock is not NTP-synchronised"

scenario v6wild
configure
printf 'LISTEN 0 4096 [::]:7881 [::]:*\n' > "$FAKE_STATE/ss-t"
export FAKE_LK_STATE=inactive
run_install
assert_has "a dual-stack [::] listener counts as a wildcard holder" "$out" "port 7881/tcp (ICE/TCP) is already bound"

scenario ipbad
configure
set_env PUBLIC_IP 10.0.0.5
printf 'rtc.syncgrowth.pl 10.0.0.5\nturn.rtc.syncgrowth.pl 10.0.0.5\n' > "$FAKE_STATE/dns"
run_install
assert_has "a PUBLIC_IP that is not local fails" "$out" "is not assigned to any local interface"

echo
echo "install.sh --apply (writes only into the setup dir)"
scenario apply
run_install --apply
assert_rc "first apply stops at the ACME placeholder" "$rc" 1
expect "the first apply still wrote .env (so a human can edit it)" [ -f "$INSTALL/.env" ]
expect ".env is mode 0600" [ "$(stat -c %a "$INSTALL/.env")" = "600" ]
expect "nothing else was written before the placeholder is fixed" [ ! -e "$INSTALL/bundle" ]
set_env ACME_EMAIL ops@syncgrowth.pl
printf 'rtc.syncgrowth.pl 141.94.31.211\nturn.rtc.syncgrowth.pl 141.94.31.211\n' > "$FAKE_STATE/dns"
run_install --apply
assert_rc "apply succeeds once ACME_EMAIL and DNS are right" "$rc" 0
for f in livekit.yaml livekit.env livekit-syncrecord.conf nginx-acme.conf nginx-wss.conf deploy-hook-rtc.sh deploy-hook-turn.sh root-steps.sh; do expect "bundle/$f was written" [ -f "$INSTALL/bundle/$f" ]; done
expect "bundle/livekit.env (the API secret) is mode 0600" [ "$(stat -c %a "$INSTALL/bundle/livekit.env")" = "600" ]
expect "the bundle dir is 0700" [ "$(stat -c %a "$INSTALL/bundle")" = "700" ]
expect "root-steps.sh is executable" [ -x "$INSTALL/bundle/root-steps.sh" ]
assert_lacks "the generated API secret is never printed" "$out" "abababababababab"
expect "the secret is in .env" grep -q '^LIVEKIT_API_SECRET=abababababababab' "$INSTALL/.env"
expect "the secret is in livekit.env only as LIVEKIT_KEYS" grep -q '^LIVEKIT_KEYS="srk.*: abababab' "$INSTALL/bundle/livekit.env"
expect_not "no other bundle file holds the secret" grep -rlq 'abababababababab' "$INSTALL/bundle/livekit.yaml" "$INSTALL/bundle/livekit-syncrecord.conf" "$INSTALL/bundle/nginx-acme.conf" "$INSTALL/bundle/nginx-wss.conf" "$INSTALL/bundle/deploy-hook-rtc.sh" "$INSTALL/bundle/deploy-hook-turn.sh" "$INSTALL/bundle/root-steps.sh"
expect_not "no placeholder is left in the rendered files" grep -rqE '\$\{[A-Z_]+\}' "$INSTALL/bundle"
expect "every rendered script is valid bash" bash -c "for f in '$INSTALL'/bundle/*.sh; do bash -n \"\$f\" || exit 1; done"
before="$(tree_hash "$INSTALL")"
run_install --apply
assert_rc "second apply succeeds" "$rc" 0
expect "second apply changed no file" [ "$(tree_hash "$INSTALL")" = "$before" ]
assert_has "second apply reports an up-to-date bundle" "$out" "bundle already up to date"
run_install
assert_has "a dry run after apply reports the files unchanged" "$out" "bundle/livekit.yaml unchanged"
set_env LIVEKIT_MEMORY_MAX 768M
run_install --apply
assert_rc "apply after a config change succeeds" "$rc" 0
assert_has "only the drop-in is reported as changed" "$out" "wrote $INSTALL/bundle/livekit-syncrecord.conf"
assert_lacks "livekit.yaml is not rewritten for a limits change" "$out" "wrote $INSTALL/bundle/livekit.yaml"
expect "the new limit is in the drop-in" grep -q '^MemoryMax=768M$' "$INSTALL/bundle/livekit-syncrecord.conf"
set_env ACME_CA 'http://insecure.example/'
run_install --apply
assert_rc "a non-https ACME CA is refused" "$rc" 1
expect "sudo was never called during apply" [ ! -e "$FAKE_LOG/sudo.log" ]

echo
echo "rendered files"
b="$INSTALL/bundle"
set_env ACME_CA https://acme-v02.api.letsencrypt.org/directory
set_env LIVEKIT_MEMORY_MAX 1G
run_install --apply
y="$(cat "$b/livekit.yaml")"
assert_has "signalling stays on 127.0.0.1:7880" "$y" "port: 7880"
assert_has "signalling is bound to loopback only" "$y" "- 127.0.0.1"
assert_has "ICE/TCP 7881" "$y" "tcp_port: 7881"
assert_has "ICE/UDP mux 7882" "$y" "udp_port: 7882"
assert_has "TURN/UDP 3478" "$y" "udp_port: 3478"
assert_has "TURN/TLS 5349" "$y" "tls_port: 5349"
assert_has "the TURN domain is the turn host" "$y" "domain: turn.rtc.syncgrowth.pl"
assert_has "TURN reads its certificate from the livekit config dir" "$y" "cert_file: $LIVEKIT_CONF_DIR/tls/turn/fullchain.pem"
assert_has "TURN reads its key from the livekit config dir" "$y" "key_file: $LIVEKIT_CONF_DIR/tls/turn/privkey.pem"
assert_has "only the public address is a candidate" "$y" "- 141.94.31.211/32"
assert_lacks "no keys: section (the pair comes from the environment)" "$y" "keys:"
assert_lacks "the primary topology has no PROXY protocol on TURN" "$y" "proxy_protocol"
assert_lacks "the primary topology terminates TURN TLS in LiveKit" "$y" "external_tls"
d="$(cat "$b/livekit-syncrecord.conf")"
assert_has "the drop-in reads the key file" "$d" "EnvironmentFile=$LIVEKIT_CONF_DIR/livekit.env"
assert_has "the drop-in caps CPU" "$d" "CPUQuota=200%"
assert_has "the drop-in caps memory" "$d" "MemoryMax=1G"
assert_has "the drop-in forbids swap" "$d" "MemorySwapMax=0"
assert_has "the SFU is the last thing the kernel may take" "$d" "OOMScoreAdjust=-500"
expect_not "the drop-in does not replace ExecStart" grep -q '^ExecStart' "$b/livekit-syncrecord.conf"
a="$(cat "$b/nginx-acme.conf")"
w="$(cat "$b/nginx-wss.conf")"
assert_has "ACME block listens on 80" "$a" "listen 80;"
assert_has "ACME block names exactly the two hosts" "$a" "server_name rtc.syncgrowth.pl turn.rtc.syncgrowth.pl;"
assert_has "ACME block serves the challenge from the webroot" "$a" "root $ACME_WEBROOT;"
assert_lacks "ACME block is not a default server" "$a$w" "default_server"
assert_has "wss block listens on the exact public address (the form existing sites use)" "$w" "listen 141.94.31.211:443 ssl;"
assert_lacks "no wildcard 443 listener" "$w" "listen 443"
assert_lacks "no wildcard 0.0.0.0 listener" "$w" "0.0.0.0"
assert_has "wss block is selected by its own name only" "$w" "server_name rtc.syncgrowth.pl;"
assert_has "wss block uses certbot's certificate" "$w" "ssl_certificate     $LETSENCRYPT_LIVE_DIR/rtc.syncgrowth.pl/fullchain.pem;"
assert_has "wss proxies to LiveKit on loopback" "$w" "proxy_pass http://127.0.0.1:7880;"
assert_has "wss upgrades to WebSocket" "$w" "proxy_set_header Upgrade \$http_upgrade;"
assert_has "the map variable is namespaced so it cannot clash with an existing one" "$w" "\$syncrecord_livekit_connection"
assert_lacks "no shared TLS session cache zone (it could clash with the existing one)" "$w" "ssl_session_cache"
assert_lacks "no catch-all server_name" "$a$w" "server_name _"
assert_lacks "no http redirect that could capture another site" "$a$w" "return 301"
expect "braces balance in the nginx snippets" bash -c "for f in '$b/nginx-acme.conf' '$b/nginx-wss.conf'; do [ \"\$(tr -cd '{' < \"\$f\" | wc -c)\" = \"\$(tr -cd '}' < \"\$f\" | wc -c)\" ] || exit 1; done"
expect "no stream file unless asked" [ ! -e "$b/nginx-stream-turn443.conf" ]

scenario split
configure
set_env TURN_ON_443 yes
run_install --apply
assert_rc "apply with the optional 443 split succeeds" "$rc" 0
expect "the stream snippet is rendered" [ -f "$INSTALL/bundle/nginx-stream-turn443.conf" ]
sy="$(cat "$INSTALL/bundle/livekit.yaml")"
assert_has "the split makes TURN require PROXY v2" "$sy" "proxy_protocol: true"
assert_has "only the public address may send the header" "$sy" "- 141.94.31.211/32"
st="$(cat "$INSTALL/bundle/nginx-stream-turn443.conf")"
assert_has "the stream listens on the public address" "$st" "listen 141.94.31.211:443;"
assert_has "SNI picks TURN for the turn host" "$st" "turn.rtc.syncgrowth.pl  syncrecord_turn;"
assert_has "everything else goes to the http sites behind it" "$st" "default       syncrecord_http;"
assert_has "the real client address is passed on" "$st" "proxy_protocol on;"
assert_has "the plan says the split is not part of root-steps.sh" "$out" "NOT part of root-steps.sh"
assert_has "the plan names the target of the manual file" "$out" "modules-enabled/60-syncrecord-turn443.conf (MANUAL"
expect_not "root-steps.sh does not install the stream file" grep -q 'turn443' "$INSTALL/bundle/root-steps.sh"
printf 'LISTEN 0 511 127.0.0.1:8444 0.0.0.0:*\n' > "$FAKE_STATE/ss-t"
run_install
assert_has "the split fails when 8444 is taken" "$out" "port 8444/tcp (nginx http sites behind the stream split) is already bound"
set_env TURN_ON_443 maybe
run_install
assert_has "a bad TURN_ON_443 is refused" "$out" "TURN_ON_443 must be yes or no"

echo
echo "root-steps.sh (pretend root, sandbox)"
scenario rs
configure
printf 'port: 7880\n' > "$LIVEKIT_CONF_DIR/livekit.yaml"
run_install --apply
assert_rc "bundle for the root steps" "$rc" 0
before="$(tree_hash "$s")"
run_root acme certs livekit wss
assert_rc "print mode needs no root and exits 0" "$rc" 0
out="$(PATH="$shims:$real" bash "$INSTALL/bundle/root-steps.sh" acme certs livekit wss 2>&1)"
assert_has "print mode lists the files it would create" "$out" "create:  $NGINX_DIR/conf.d/rtc-syncgrowth-wss.conf"
assert_has "print mode shows nginx -t before the reload" "$out" "+ nginx -t"
assert_has "print mode shows the certbot commands" "$out" "certbot certonly --webroot"
assert_has "print mode warns that livekit drops calls" "$out" "active calls drop for a few seconds"
expect "print mode changed nothing at all" [ "$(tree_hash "$s")" = "$before" ]
out="$(PATH="$shims:$real" bash "$INSTALL/bundle/root-steps.sh" --run acme 2>&1)"
rc=$?
assert_rc "--run as a normal user is refused" "$rc" 2
out="$(PATH="$shims:$real" bash "$INSTALL/bundle/root-steps.sh" 2>&1)"
rc=$?
assert_rc "no step is a usage error" "$rc" 2

run_root --run livekit
assert_rc "livekit before certs is refused" "$rc" 1
assert_has "it says to run certs first" "$out" "run step certs first"
expect "and it replaced nothing" [ "$(cat "$LIVEKIT_CONF_DIR/livekit.yaml")" = "port: 7880" ]

run_root --run acme certs livekit wss
assert_rc "all four steps succeed as root" "$rc" 0
expect "ACME block installed" [ -f "$NGINX_DIR/conf.d/rtc-syncgrowth-acme.conf" ]
expect "wss block installed" [ -f "$NGINX_DIR/conf.d/rtc-syncgrowth-wss.conf" ]
expect "webroot created" [ -d "$ACME_WEBROOT" ]
expect "rtc renewal hook installed executable" [ -x "$LETSENCRYPT_HOOK_DIR/syncrecord-rtc.sh" ]
expect "turn renewal hook installed executable" [ -x "$LETSENCRYPT_HOOK_DIR/syncrecord-turn.sh" ]
expect "certbot ran for the rtc host" grep -q -- "--cert-name rtc.syncgrowth.pl -d rtc.syncgrowth.pl" "$FAKE_LOG/certbot.log"
expect "certbot ran for the turn host" grep -q -- "--cert-name turn.rtc.syncgrowth.pl -d turn.rtc.syncgrowth.pl" "$FAKE_LOG/certbot.log"
expect "certbot never reissues a valid certificate" grep -q -- "--keep-until-expiring" "$FAKE_LOG/certbot.log"
expect "the TURN certificate was copied for livekit" grep -q 'CERT turn.rtc.syncgrowth.pl' "$LIVEKIT_CONF_DIR/tls/turn/fullchain.pem"
expect "the TURN key was copied for livekit" grep -q 'KEY turn.rtc.syncgrowth.pl' "$LIVEKIT_CONF_DIR/tls/turn/privkey.pem"
expect "the TURN key is not world readable" [ "$(stat -c %a "$LIVEKIT_CONF_DIR/tls/turn/privkey.pem")" = "640" ]
expect "the livekit config was replaced" grep -q 'tls_port: 5349' "$LIVEKIT_CONF_DIR/livekit.yaml"
expect "the original config was kept once" [ "$(cat "$LIVEKIT_CONF_DIR/livekit.yaml.pre-syncrecord")" = "port: 7880" ]
expect "the key file is not world readable" [ "$(stat -c %a "$LIVEKIT_CONF_DIR/livekit.env")" = "640" ]
expect "the drop-in is installed under livekit.service.d" [ -f "$SYSTEMD_DIR/livekit.service.d/50-syncrecord.conf" ]
expect "nginx was tested before each reload" [ "$(count "$FAKE_LOG/nginx.log" 'nginx -t')" = 2 ]
expect "nginx was reloaded once per nginx step" [ "$(count "$FAKE_LOG/systemctl.log" 'reload nginx')" = 2 ]
expect "livekit was restarted once, after its files changed (not by the hook before the config existed)" [ "$(count "$FAKE_LOG/systemctl.log" 'restart livekit')" = 1 ]
assert_has "the livekit step reports the health check" "$out" "livekit answers OK on 127.0.0.1:7880"
tree_after="$(tree_hash "$s")"
: > "$FAKE_LOG/systemctl.log"
: > "$FAKE_LOG/nginx.log"
run_root --run acme certs livekit wss
assert_rc "second run succeeds" "$rc" 0
assert_has "second run leaves files alone" "$out" "unchanged: $NGINX_DIR/conf.d/rtc-syncgrowth-wss.conf"
assert_has "second run leaves the livekit config alone" "$out" "unchanged: $LIVEKIT_CONF_DIR/livekit.yaml"
expect "second run reloaded nothing" [ ! -s "$FAKE_LOG/systemctl.log" ]
expect "second run ran no nginx -t" [ ! -s "$FAKE_LOG/nginx.log" ]
assert_has "second run says nothing changed" "$out" "nothing changed"
expect "second run changed no file" [ "$(tree_hash "$s")" = "$tree_after" ]

scenario rsfail
configure
run_install --apply
export FAKE_NGINX_T_RC=1
run_root --run acme
assert_rc "a failing nginx -t fails the step" "$rc" 1
assert_has "the failure says nothing was reloaded" "$out" "nothing was reloaded"
expect "the snippet was removed again" [ ! -e "$NGINX_DIR/conf.d/rtc-syncgrowth-acme.conf" ]
expect "nginx was not reloaded" [ ! -s "$FAKE_LOG/systemctl.log" ]
export FAKE_NGINX_T_RC=0
run_root --run acme certs
printf '# an existing, working snippet\n' > "$NGINX_DIR/conf.d/rtc-syncgrowth-wss.conf"
export FAKE_NGINX_T_RC=1
run_root --run wss
assert_rc "a failing nginx -t on a replacement fails" "$rc" 1
expect "the previous snippet is put back exactly" [ "$(cat "$NGINX_DIR/conf.d/rtc-syncgrowth-wss.conf")" = "# an existing, working snippet" ]
export FAKE_NGINX_T_RC=0

scenario rsunhealthy
configure
printf 'port: 7880\n' > "$LIVEKIT_CONF_DIR/livekit.yaml"
run_install --apply
run_root --run certs
export FAKE_CURL_BODY=down
run_root --run livekit
assert_rc "an unhealthy LiveKit fails the step" "$rc" 1
assert_has "the failure names the rollback" "$out" "did not become healthy"
expect "the previous config is back" [ "$(cat "$LIVEKIT_CONF_DIR/livekit.yaml")" = "port: 7880" ]
expect "the new key file was removed again" [ ! -e "$LIVEKIT_CONF_DIR/livekit.env" ]
expect "the new drop-in was removed again" [ ! -e "$SYSTEMD_DIR/livekit.service.d/50-syncrecord.conf" ]
expect "LiveKit was restarted twice: with the new files, then with the old" [ "$(count "$FAKE_LOG/systemctl.log" 'restart livekit')" = 2 ]

scenario sudoscan
grep -nE '(^|[;&|(]|\$\()[[:space:]]*sudo[[:space:]]' "$lk/install.sh" "$lk/proof.sh" "$lk/preflight-readonly.sh" "$lk/root-steps.sh.tmpl" "$lk"/hooks/* > "$work/sudo-scan" 2>&1
expect "no script executes sudo" [ ! -s "$work/sudo-scan" ]

echo
echo "nginx -t in a throw-away prefix"
nginx_t() { # dir: nginx -t on dir/nginx.conf with a local nginx, else the local nginx docker image; prints the output
  local d="$1"
  if command -v nginx > /dev/null 2>&1; then
    nginx -t -c "$d/nginx.conf" -p "$d" 2>&1
  else
    docker run --rm --network none --entrypoint nginx --memory 128m --memory-swap 128m --oom-score-adj=800 --user "$(id -u):$(id -g)" -v "$(dirname "$d"):$(dirname "$d"):ro" nginx:1.27-alpine -t -c "$d/nginx.conf" -p "$d" 2>&1
  fi
}
# nginx -t binds its listeners (a test cannot own 141.94.31.211, 443 or 80): the copies under test listen on loopback high ports instead;
# everything else in the rendered text is checked as it is.
tn() { sed -e 's/141\.94\.31\.211/127.0.0.1/g' -e 's/:443;/:8443;/; s/:443 ssl/:8443 ssl/; s/listen 80;/listen 8080;/' "$1" > "$2"; }
# the certificate paths are asserted as text elsewhere; for nginx -t they point at a throw-away self-signed pair
certs_here() { sed -i -E "s|^([[:space:]]*ssl_certificate[[:space:]]+).*|\\1$s/ssl/fullchain.pem;|; s|^([[:space:]]*ssl_certificate_key[[:space:]]+).*|\\1$s/ssl/privkey.pem;|" "$1"; }
nginx_available=0
if command -v nginx > /dev/null 2>&1; then nginx_available=1
elif command -v docker > /dev/null 2>&1 && docker image inspect nginx:1.27-alpine > /dev/null 2>&1; then nginx_available=1; fi
if [ "$nginx_available" = 1 ]; then
  scenario ngx
  configure
  certdir="$s/le/live/rtc.syncgrowth.pl"
  mkdir -p "$certdir" "$s/ssl"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$certdir/privkey.pem" -out "$certdir/fullchain.pem" -days 2 -subj "/CN=rtc.syncgrowth.pl" 2> /dev/null
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$s/ssl/privkey.pem" -out "$s/ssl/fullchain.pem" -days 2 -subj "/CN=other.syncgrowth.pl" 2> /dev/null
  run_install --apply
  ngx="$s/ngx"
  mkdir -p "$ngx/conf.d" "$ngx/sites-enabled" "$ngx/modules-enabled"
  cat > "$ngx/nginx.conf" << EOF
pid /tmp/nginx-test.pid;
error_log stderr;
include modules-enabled/*.conf;
events { worker_connections 16; }
http {
    access_log off;
    client_body_temp_path /tmp/nginx-test-body;
    proxy_temp_path /tmp/nginx-test-proxy;
    fastcgi_temp_path /tmp/nginx-test-fcgi;
    uwsgi_temp_path /tmp/nginx-test-uwsgi;
    scgi_temp_path /tmp/nginx-test-scgi;
    include conf.d/*.conf;
    include sites-enabled/*;
}
EOF
  tn "$fixtures/nginx/sites-enabled/other-site" "$ngx/sites-enabled/other-site"
  sed -i "s|/etc/ssl/other|$s/ssl|" "$ngx/sites-enabled/other-site"
  out="$(nginx_t "$ngx")"
  rc=$?
  assert_rc "control: the existing site alone passes nginx -t" "$rc" 0
  tn "$b/nginx-acme.conf" "$ngx/conf.d/rtc-syncgrowth-acme.conf"
  tn "$b/nginx-wss.conf" "$ngx/conf.d/rtc-syncgrowth-wss.conf"
  certs_here "$ngx/conf.d/rtc-syncgrowth-wss.conf"
  out="$(nginx_t "$ngx")"
  rc=$?
  assert_rc "the rendered ACME and wss snippets pass nginx -t next to an existing 443 site" "$rc" 0
  [ "$rc" = 0 ] || printf '%s\n' "$out" | sed 's/^/        nginx: /'
  assert_lacks "and nginx has no complaint about a conflicting server name" "$out" "conflicting server name"
  sed -i 's|proxy_pass http://127.0.0.1:7880;|proxy_pass http://127.0.0.1:7880|' "$ngx/conf.d/rtc-syncgrowth-wss.conf"
  out="$(nginx_t "$ngx")"
  rc=$?
  expect "control: a broken snippet does fail nginx -t (the check can fail)" [ "$rc" != 0 ]
  tn "$b/nginx-wss.conf" "$ngx/conf.d/rtc-syncgrowth-wss.conf"
  certs_here "$ngx/conf.d/rtc-syncgrowth-wss.conf"
  tn "$fixtures/nginx/sites-enabled/other-site" "$ngx/sites-enabled/dup"
  sed -i "s|/etc/ssl/other|$s/ssl|; s|other.syncgrowth.pl|rtc.syncgrowth.pl|" "$ngx/sites-enabled/dup"
  out="$(nginx_t "$ngx")"
  assert_has "control: a second server_name for the rtc host is what nginx warns about" "$out" "conflicting server name"
  rm "$ngx/conf.d/rtc-syncgrowth-wss.conf"
  rm "$ngx/sites-enabled/dup"
  scenario ngxsplit
  configure
  set_env TURN_ON_443 yes
  run_install --apply
  ngx2="$s/ngx"
  mkdir -p "$ngx2/conf.d" "$ngx2/sites-enabled" "$ngx2/modules-enabled" "$s/ssl"
  cp "$ngx/nginx.conf" "$ngx2/nginx.conf"
  tn "$INSTALL/bundle/nginx-stream-turn443.conf" "$ngx2/modules-enabled/60-syncrecord-turn443.conf"
  cat > "$ngx2/sites-enabled/other-site" << EOF
server {
    listen 127.0.0.1:8444 ssl proxy_protocol;
    server_name other.syncgrowth.pl;
    set_real_ip_from 127.0.0.1;
    real_ip_header proxy_protocol;
    ssl_certificate $s/ssl/fullchain.pem;
    ssl_certificate_key $s/ssl/privkey.pem;
}
EOF
  cp "$work/ngx/ssl/"* "$s/ssl/"
  out="$(nginx_t "$ngx2")"
  rc=$?
  assert_rc "the optional stream split passes nginx -t with the http listeners moved behind it" "$rc" 0
else
  skip "nginx -t: no nginx binary and no local nginx:1.27-alpine image here; the structural assertions above are the only syntax check of the nginx snippets"
fi

echo
echo "docker alternative"
if command -v docker > /dev/null 2>&1; then
  out="$(LIVEKIT_API_KEY=a LIVEKIT_API_SECRET=b docker compose -f "$lk/docker-compose.alt.yml" config 2>&1)"
  rc=$?
  assert_rc "docker-compose.alt.yml validates with the key pair" "$rc" 0
  assert_has "the alternative uses host networking" "$out" "network_mode: host"
  assert_has "the alternative caps the SFU like the drop-in" "$out" "mem_limit: \"1073741824\""
  out="$(env -u LIVEKIT_API_KEY -u LIVEKIT_API_SECRET docker compose -f "$lk/docker-compose.alt.yml" config 2>&1)"
  rc=$?
  expect "it refuses to render without a key pair" [ "$rc" != 0 ]
else
  skip "docker compose config of the alternative: docker is not installed here"
fi
expect_not "no Caddy file or reference is left in deploy/livekit (the preflight may look for a running caddy)" grep -rliE 'caddy' "$lk" --exclude=run.sh --exclude=preflight-readonly.sh

# ------------------------------------------------------------------------------------- existing stream split mode (OVH host)
echo
echo "existing stream split mode (fixture: the real nginx / certbot / unit files of the OVH host, capture Z-8213)"
split_scenario() { # name: the sandbox holds the real files of the OVH host (fixtures/existing-split)
  local x="$fixtures/existing-split"
  scenario "$1"
  rm -r "$s/nginx"
  mkdir -p "$s/nginx/conf.d" "$s/nginx/modules-enabled" "$s/nginx/sites-enabled" "$s/le/renewal" "$s/le/hooks"
  cp "$x/nginx.conf" "$s/nginx/nginx.conf"
  cp "$x"/modules-enabled/* "$s/nginx/modules-enabled/"
  cp "$x"/sites-enabled/* "$s/nginx/sites-enabled/"
  cp "$x"/letsencrypt/renewal/* "$s/le/renewal/"
  sed "s|/etc/livekit|$LIVEKIT_CONF_DIR|g" "$x/letsencrypt/renewal-hooks/deploy/livekit.sh" > "$s/le/hooks/livekit.sh"
  chmod 755 "$s/le/hooks/livekit.sh"
  sed "s|/etc/livekit|$LIVEKIT_CONF_DIR|g" "$x/livekit.service" > "$s/unit"
}
configure_split() { # all Daniel supplies in this mode: the key pair. ACME email and turn DNS stay as they are (placeholder / no record)
  install -m 600 "$lk/.env.example" "$INSTALL/.env"
  set_env LIVEKIT_API_KEY srk0123456789abcdef
  set_env LIVEKIT_API_SECRET 0123456789abcdef0123456789abcdef
  printf 'rtc.syncgrowth.pl 141.94.31.211\n' > "$FAKE_STATE/dns"
}
turn_section() { grep -v '^ *#' "$1" | sed -n '/^turn:/,/^[a-z]/p'; }

split_scenario splitdry
configure_split
before="$(tree_hash "$s")"
run_install
assert_rc "split mode: the dry run passes with the ACME placeholder and no turn DNS record" "$rc" 0
assert_has "split mode is auto-detected from modules-enabled" "$out" "existing stream split mode ($s/nginx/modules-enabled/60-rtc-stream.conf: listen 141.94.31.211:443 (ssl_preread on))"
assert_has "the stream split is reported in the nginx section" "$out" "the host's stream split: $s/nginx/modules-enabled/60-rtc-stream.conf: listen 141.94.31.211:443 (ssl_preread on)"
assert_has "the plan says it adds nothing to nginx" "$out" "this plan adds nothing to nginx"
assert_has "the 5349 upstream of the split is verified" "$out" "the stream has an upstream to 127.0.0.1:5349"
assert_has "the existing wss of nginx is verified" "$out" "nginx already serves rtc.syncgrowth.pl and proxies it to 127.0.0.1:7880"
assert_has "the existing certbot lineage is kept" "$out" "the existing certbot lineage of rtc.syncgrowth.pl is $s/le/renewal/rtc.syncgrowth.pl.conf"
assert_has "the existing deploy hook is recognised by the cert path" "$out" "$s/le/hooks/livekit.sh"
assert_has "the ACME email is not needed" "$out" "TURN_HOST, ACME_EMAIL and ACME_CA are not used in this mode"
assert_has "5349 is checked on loopback as the upstream" "$out" "port 5349/tcp held on"
assert_lacks "no turn DNS card in this mode" "$out" "DNS: turn.rtc.syncgrowth.pl"
assert_lacks "no ACME placeholder failure in this mode" "$out" "ACME_EMAIL is still a placeholder"
assert_has "rtc DNS is still checked" "$out" "DNS: rtc.syncgrowth.pl -> 141.94.31.211"
assert_has "the only root step is livekit" "$out" "root-steps.sh --run livekit"
assert_lacks "no acme step" "$out" "root-steps.sh --run acme"
assert_lacks "no certs step" "$out" "root-steps.sh --run certs"
assert_lacks "no wss step" "$out" "root-steps.sh --run wss"
assert_has "the read-only check is part of the plan" "$out" "root-steps.sh check"
assert_has "the firewall card names the needed ports and 5349 as internal" "$out" "5349/tcp is only the internal upstream"
assert_lacks "the firewall card does not ask to open 5349" "$out" "7882/udp, 3478/udp, 5349/tcp"
assert_has "0 failed checks" "$out" "0 failed check(s)"
expect "the dry run wrote nothing" [ "$before" = "$(tree_hash "$s")" ]

split_scenario splitapply
configure_split
nginx_before="$(tree_hash "$NGINX_DIR")"
le_before="$(tree_hash "$s/le")"
run_install --apply
assert_rc "split mode: --apply succeeds" "$rc" 0
b="$INSTALL/bundle"
expect "the bundle holds only the LiveKit files (no nginx snippet, no deploy hook)" [ "$(cd "$b" && LC_ALL=C ls | tr '\n' ' ')" = "livekit-syncrecord.conf livekit.env livekit.yaml root-steps.sh " ]
y="$b/livekit.yaml"
[ -z "${LIVEKIT_TEST_KEEP:-}" ] || { mkdir -p "$LIVEKIT_TEST_KEEP"; cp "$y" "$LIVEKIT_TEST_KEEP/livekit.yaml"; cp "$b/root-steps.sh" "$LIVEKIT_TEST_KEEP/root-steps.sh"; printf '%s\n' "$out" > "$LIVEKIT_TEST_KEEP/install.out"; }
assert_has "the TURN domain is the RTC host (the certificate nginx already serves)" "$(turn_section "$y")" "domain: rtc.syncgrowth.pl"
assert_has "TURN/TLS stays on 5349" "$(turn_section "$y")" "tls_port: 5349"
assert_has "TURN/UDP stays on 3478" "$(turn_section "$y")" "udp_port: 3478"
assert_has "TURN reads the cert file the host's deploy hook writes" "$(turn_section "$y")" "cert_file: $LIVEKIT_CONF_DIR/tls/fullchain.pem"
assert_has "TURN reads the key file the host's deploy hook writes" "$(turn_section "$y")" "key_file: $LIVEKIT_CONF_DIR/tls/privkey.pem"
assert_lacks "TURN has no bind restriction: 127.0.0.1:5349 stays reachable for the stream" "$(turn_section "$y")" "bind_addresses"
assert_lacks "no PROXY protocol towards the host's stream (it sends none)" "$(cat "$y")" "proxy_protocol"
assert_has "signalling stays on loopback 7880" "$(cat "$y")" "port: 7880"
assert_has "signalling is bound to 127.0.0.1 only" "$(sed -n '/^bind_addresses:/,/^[a-z]/p' "$y")" "- 127.0.0.1"
assert_has "media TCP is unchanged" "$(cat "$y")" "tcp_port: 7881"
assert_has "media UDP is unchanged" "$(cat "$y")" "udp_port: 7882"
assert_has "the public address is still the only ICE address" "$(cat "$y")" "141.94.31.211/32"
assert_lacks "no secret in the rendered yaml" "$(cat "$y")" "0123456789abcdef0123456789abcdef"
assert_lacks "no unreplaced placeholder" "$(cat "$y")" '${'
assert_has "the drop-in keeps the collector safe: CPU quota" "$(cat "$b/livekit-syncrecord.conf")" "CPUQuota=200%"
assert_has "the drop-in: memory cap" "$(cat "$b/livekit-syncrecord.conf")" "MemoryMax=1G"
assert_has "the drop-in: no swap" "$(cat "$b/livekit-syncrecord.conf")" "MemorySwapMax=0"
assert_has "the script knows it is in split mode" "$(cat "$b/root-steps.sh")" 'SPLIT_MODE="yes"'
assert_lacks "the script does not carry the ACME email" "$(cat "$b/root-steps.sh")" "example.invalid"
expect "applying the plan touched nothing in nginx" [ "$nginx_before" = "$(tree_hash "$NGINX_DIR")" ]
expect "applying the plan touched nothing in letsencrypt" [ "$le_before" = "$(tree_hash "$s/le")" ]

# root-steps.sh in split mode (pretend root)
mkdir -p "$LIVEKIT_CONF_DIR"
printf 'port: 7880\n# the host config nobody could read\n' > "$LIVEKIT_CONF_DIR/livekit.yaml"
hook_before="$(tree_hash "$s/le/hooks")"
tree_before="$(tree_hash "$s")"
for st in acme certs wss; do
  run_root --run "$st"
  assert_rc "split mode: root-steps.sh --run $st is refused" "$rc" 2
  assert_has "the refusal names the stream split ($st)" "$out" "step $st is refused: this host already has an nginx stream split on 443"
done
expect "refused steps changed nothing" [ "$tree_before" = "$(tree_hash "$s")" ]
expect "refused steps ran no certbot" [ ! -s "$FAKE_LOG/certbot.log" ]
expect "refused steps ran no systemctl" [ ! -s "$FAKE_LOG/systemctl.log" ]
run_root --run livekit
assert_rc "split mode: livekit stops without the host's certificate pair" "$rc" 1
assert_has "it names the missing pair" "$out" "$LIVEKIT_CONF_DIR/tls/fullchain.pem"
expect "the missing pair left the config alone" [ "$(cat "$LIVEKIT_CONF_DIR/livekit.yaml")" = "$(printf 'port: 7880\n# the host config nobody could read')" ]
expect "nothing was restarted without a certificate" [ ! -s "$FAKE_LOG/systemctl.log" ]
mkdir -p "$LIVEKIT_CONF_DIR/tls"
printf 'CERT rtc\n' > "$LIVEKIT_CONF_DIR/tls/fullchain.pem"
printf 'KEY rtc\n' > "$LIVEKIT_CONF_DIR/tls/privkey.pem"
tree_before="$(tree_hash "$s")"
out="$(PATH="$shims:$real" bash "$b/root-steps.sh" livekit 2>&1)"
assert_lacks "print mode mentions no nginx" "$out" "nginx"
assert_lacks "print mode mentions no certbot" "$out" "certbot"
expect "print mode changed nothing" [ "$tree_before" = "$(tree_hash "$s")" ]
run_root --run livekit
assert_rc "split mode: the livekit step runs" "$rc" 0
assert_has "it checks the TLS handshake on 127.0.0.1:5349" "$out" "127.0.0.1:5349"
expect "the new yaml is installed" grep -q 'domain: rtc.syncgrowth.pl' "$LIVEKIT_CONF_DIR/livekit.yaml"
expect "the old config is kept once" grep -q 'host config nobody could read' "$LIVEKIT_CONF_DIR/livekit.yaml.pre-syncrecord"
expect "the key file is installed" [ -s "$LIVEKIT_CONF_DIR/livekit.env" ]
expect "the limits drop-in is installed" grep -q 'MemoryMax=1G' "$SYSTEMD_DIR/livekit.service.d/50-syncrecord.conf"
expect "LiveKit was restarted exactly once" [ "$(count "$FAKE_LOG/systemctl.log" 'restart livekit')" = 1 ]
expect "nginx was never reloaded" [ "$(count "$FAKE_LOG/systemctl.log" 'reload nginx')" = 0 ]
expect "no certbot ran" [ ! -e "$FAKE_LOG/certbot.log" ]
expect "no nginx -t ran (nothing of nginx is changed)" [ ! -e "$FAKE_LOG/nginx.log" ]
expect "the host's deploy hook is untouched and no hook was added" [ "$hook_before" = "$(tree_hash "$s/le/hooks")" ]
expect "nginx is untouched" [ "$nginx_before" = "$(tree_hash "$NGINX_DIR")" ]
expect "the letsencrypt tree is untouched" [ "$le_before" = "$(tree_hash "$s/le")" ]
expect "the certificate pair is untouched" [ "$(cat "$LIVEKIT_CONF_DIR/tls/fullchain.pem")" = "CERT rtc" ]
after="$(tree_hash "$s")"
run_root --run livekit
assert_rc "second run succeeds" "$rc" 0
expect "second run changes no file" [ "$after" = "$(tree_hash "$s")" ]
expect "second run restarts nothing" [ "$(count "$FAKE_LOG/systemctl.log" 'restart livekit')" = 1 ]
run_root check
assert_rc "split mode: check passes on a healthy service" "$rc" 0
assert_has "check says the handshake works" "$out" "TLS handshake"
expect "check changed nothing" [ "$after" = "$(tree_hash "$s")" ]
FAKE_TLS_5349=down run_root check
assert_rc "split mode: check fails when 5349 does not answer" "$rc" 1
assert_has "check names the failing upstream" "$out" "127.0.0.1:5349"

split_scenario splitbad
configure_split
run_install --apply
mkdir -p "$LIVEKIT_CONF_DIR/tls"
printf 'CERT rtc\n' > "$LIVEKIT_CONF_DIR/tls/fullchain.pem"
printf 'KEY rtc\n' > "$LIVEKIT_CONF_DIR/tls/privkey.pem"
printf 'port: 7880\n# the host config nobody could read\n' > "$LIVEKIT_CONF_DIR/livekit.yaml"
FAKE_TLS_5349=down run_root --run livekit
assert_rc "split mode: a dead 5349 handshake rolls the step back" "$rc" 1
expect "the previous config is restored" [ "$(cat "$LIVEKIT_CONF_DIR/livekit.yaml")" = "$(printf 'port: 7880\n# the host config nobody could read')" ]
expect "the new drop-in was removed again" [ ! -e "$SYSTEMD_DIR/livekit.service.d/50-syncrecord.conf" ]
expect "LiveKit was restarted twice: with the new files, then with the old" [ "$(count "$FAKE_LOG/systemctl.log" 'restart livekit')" = 2 ]

split_scenario splitbadhttp
configure_split
run_install --apply
mkdir -p "$LIVEKIT_CONF_DIR/tls"
printf 'CERT rtc\n' > "$LIVEKIT_CONF_DIR/tls/fullchain.pem"
printf 'KEY rtc\n' > "$LIVEKIT_CONF_DIR/tls/privkey.pem"
printf 'port: 7880\n' > "$LIVEKIT_CONF_DIR/livekit.yaml"
FAKE_CURL_BODY=down run_root --run livekit
assert_rc "split mode: a signalling endpoint that does not say OK rolls the step back" "$rc" 1
expect "the previous config is restored after the signalling failure" [ "$(cat "$LIVEKIT_CONF_DIR/livekit.yaml")" = "port: 7880" ]

scenario nsplitcheck
configure
run_install --apply
run_root check
assert_rc "the default mode has no check step" "$rc" 2
assert_has "check says it belongs to the stream split mode" "$out" "existing stream split mode"

# overrides, negative controls and scanner edge cases
split_scenario splitno
configure
set_env EXISTING_STREAM_SPLIT no
run_install
assert_rc "NEGATIVE CONTROL: EXISTING_STREAM_SPLIT=no on the OVH host is refused" "$rc" 1
assert_has "the old plan is caught as a CONFLICT with the stream listener" "$out" "CONFLICT: this plan would add nginx-wss.conf with 'listen 141.94.31.211:443' (an http listener)"
assert_has "the conflict names the existing stream listener" "$out" "nginx already has a stream listener on that address ($s/nginx/modules-enabled/60-rtc-stream.conf: listen 141.94.31.211:443 (ssl_preread on))"
assert_has "it is the only failed check" "$out" "1 failed check(s)"
set_env TURN_ON_443 yes
run_install
assert_has "the optional 443 stream is a second stream listener conflict" "$out" "(a second stream listener)"
assert_has "both conflicts fail the plan" "$out" "2 failed check(s)"

split_scenario splitenv
configure
EXISTING_STREAM_SPLIT=no run_install
assert_has "the environment overrides the setting file too" "$out" "CONFLICT"

split_scenario splitturn443
configure_split
set_env TURN_ON_443 yes
run_install
assert_rc "TURN_ON_443=yes is refused in split mode" "$rc" 1
assert_has "the refusal says the host already has the stream listener" "$out" "TURN_ON_443=yes would add a second stream listener on 141.94.31.211:443"

split_scenario splitnopreread
configure
sed -i '/ssl_preread on;/d' "$s/nginx/modules-enabled/60-rtc-stream.conf"
run_install
assert_has "a stream on 443 without ssl_preread is no split" "$out" "nginx has a stream listener on 443"
assert_lacks "and it does not switch the mode" "$out" "EXISTING_STREAM_SPLIT=auto: existing stream split mode"
assert_has "and the old plan collides with it" "$out" "CONFLICT"

split_scenario splitcommented
configure
sed -i 's/^/#/' "$s/nginx/modules-enabled/60-rtc-stream.conf"
run_install
assert_lacks "a commented-out stream is not a split" "$out" "EXISTING_STREAM_SPLIT=auto: existing stream split mode"
assert_lacks "and not a conflict" "$out" "CONFLICT"
assert_rc "and the primary plan is unchanged" "$rc" 0

split_scenario splitotherport
configure
sed -i 's/141.94.31.211:443/127.0.0.1:9443/' "$s/nginx/modules-enabled/60-rtc-stream.conf"
run_install
assert_lacks "a stream on another address is not the 443 split" "$out" "EXISTING_STREAM_SPLIT=auto: existing stream split mode"
assert_lacks "and no conflict" "$out" "CONFLICT"

split_scenario splitwild
configure_split
sed -i 's/141.94.31.211:443/443/' "$s/nginx/modules-enabled/60-rtc-stream.conf"
run_install
assert_has "a wildcard stream listen on 443 is the split too" "$out" "existing stream split mode"

split_scenario splitmain
configure_split
cat "$s/nginx/modules-enabled/60-rtc-stream.conf" >> "$s/nginx/nginx.conf"
rm "$s/nginx/modules-enabled/60-rtc-stream.conf"
run_install
assert_has "a stream block inside nginx.conf is found too" "$out" "existing stream split mode ($s/nginx/nginx.conf: listen 141.94.31.211:443 (ssl_preread on))"

scenario splitforcedbare
configure_split
set_env EXISTING_STREAM_SPLIT yes
run_install
assert_rc "EXISTING_STREAM_SPLIT=yes without any stream is refused" "$rc" 1
assert_has "it says what is missing" "$out" "EXISTING_STREAM_SPLIT=yes, but no stream"

split_scenario splitbadvalue
configure_split
set_env EXISTING_STREAM_SPLIT sometimes
run_install
assert_rc "an invalid EXISTING_STREAM_SPLIT is refused" "$rc" 1
assert_has "it lists the values" "$out" "EXISTING_STREAM_SPLIT must be auto, yes or no"

split_scenario splitwarn
configure_split
rm "$s/nginx/sites-enabled/rtc.conf"
sed -i 's/127.0.0.1:5349/127.0.0.1:5350/' "$s/nginx/modules-enabled/60-rtc-stream.conf"
rm "$s/le/hooks/livekit.sh"
run_install
assert_has "a missing wss is a warning, not a plan change" "$out" "no readable nginx server_name for rtc.syncgrowth.pl proxies to 127.0.0.1:7880"
assert_has "a stream without the 5349 upstream is a warning" "$out" "no stream upstream to 127.0.0.1:5349 was found"
assert_has "a missing deploy hook is a warning" "$out" "no readable file in"

split_scenario splitcert
configure_split
set_env TURN_CERT_FILE /srv/tls/chain.pem
set_env TURN_KEY_FILE /srv/tls/key.pem
run_install --apply
assert_has "TURN_CERT_FILE is rendered" "$(turn_section "$INSTALL/bundle/livekit.yaml")" "cert_file: /srv/tls/chain.pem"
assert_has "TURN_KEY_FILE is rendered" "$(turn_section "$INSTALL/bundle/livekit.yaml")" "key_file: /srv/tls/key.pem"
set_env TURN_CERT_FILE relative/chain.pem
run_install
assert_has "a relative cert path is refused" "$out" "TURN_CERT_FILE must be an absolute path"

scenario nsplitcert
configure
set_env TURN_CERT_FILE /srv/tls/chain.pem
run_install
assert_has "outside the split mode TURN_CERT_FILE is ignored, loudly" "$out" "apply only in the existing stream split mode: ignored"

echo
echo "preflight-readonly.sh"
scenario pre
export FAKE_UNIT="$work/pre-unit"
{ cat "$fixtures/livekit.service"; echo 'Environment=LIVEKIT_KEYS=prekey: presecretvalue'; echo 'ExecStart=/usr/local/bin/livekit-server --config /etc/livekit/livekit.yaml --keys k2: leakysecret'; } > "$FAKE_UNIT"
out="$(PATH="$shims:$real" bash "$lk/preflight-readonly.sh" 2>&1)"
rc=$?
assert_rc "preflight runs without root and without failing" "$rc" 0
assert_has "preflight prints listeners" "$out" "== ss -ltnup"
assert_has "preflight prints docker state" "$out" "== docker ps"
assert_has "preflight says it wrote nothing" "$out" "read-only"
assert_has "preflight reads the livekit.service state" "$out" "== livekit.service"
assert_has "preflight prints the unit text" "$out" "ExecStart=/usr/local/bin/livekit-server --config /etc/livekit/livekit.yaml"
assert_has "preflight reads nginx" "$out" "nginx version: nginx/1.28.0"
assert_has "preflight prints the nginx build features" "$out" "--with-stream=dynamic"
assert_has "preflight reads the include lines of nginx.conf" "$out" "== nginx"
assert_has "preflight reads certbot state" "$out" "== certbot"
assert_lacks "an Environment line with a key is redacted" "$out" "presecretvalue"
assert_lacks "a --keys value is redacted" "$out" "leakysecret"
assert_has "the redaction is visible" "$out" "<redacted"
expect "preflight never calls sudo" [ ! -e "$FAKE_LOG/sudo.log" ]

echo
echo "proof.sh (failure path, nothing listens)"
port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
set +e
out="$(LIVEKIT_API_KEY=testkey1234567890 LIVEKIT_API_SECRET=testsecret-do-not-print-0123456789 bash "$lk/proof.sh" --rtc-host rtc.test --turn-host turn.test --connect-ip 127.0.0.1 --https-port "$port" --tcp-port "$port" --udp-port "$port" --turn-udp-port "$port" --turn-tls-port "$port" 2>&1)"
rc=$?
set -e
assert_rc "proof.sh fails when there is no server" "$rc" 1
assert_has "the verdict is FAIL" "$out" "VERDICT: FAIL"
assert_has "the wss tls row fails" "$out" "FAIL   tls rtc.test (wss)"
assert_has "the turns tls row fails" "$out" "FAIL   tls turn.test (turns :$port)"
assert_has "TCP 7881 fails clearly" "$out" "ice/tcp $port"
assert_has "the combined 443 row is used when TURN/TLS shares the port" "$out" "turn/tls $port (also 443)"
assert_lacks "the API secret is never printed" "$out" "testsecret-do-not-print"
assert_lacks "the API key is never printed" "$out" "testkey1234567890"
out="$(LIVEKIT_API_KEY=testkey1234567890 LIVEKIT_API_SECRET=testsecret-do-not-print-0123456789 bash "$lk/proof.sh" --rtc-host rtc.test --turn-host turn.test --connect-ip 127.0.0.1 --https-port "$port" --tcp-port "$port" --udp-port "$port" --turn-udp-port "$port" --turn-tls-port "$((port + 1))" --browser relay-tls 2>&1 || true)"
assert_has "with TURN/TLS off 443 the advertised URL is reported as informational" "$out" "INFO   turn/tls on 443 (advertised)"
assert_has "relay-tls fails clearly when nothing serves TURN/TLS on 443" "$out" "nothing serves TURN/TLS there"
out="$(LIVEKIT_API_KEY='' LIVEKIT_API_SECRET='' bash "$lk/proof.sh" --rtc-host rtc.test --turn-host turn.test --connect-ip 127.0.0.1 --https-port "$port" --tcp-port "$port" --udp-port "$port" --turn-udp-port "$port" 2>&1 || true)"
assert_has "a missing key pair is a failed row, not a silent skip" "$out" "LIVEKIT_API_KEY / LIVEKIT_API_SECRET are not set"
out="$(bash "$lk/proof.sh" --bogus 2>&1 || true)"
assert_has "an unknown option is a usage error" "$out" "unknown argument"
out="$(bash "$lk/proof.sh" --turn-tls-port x 2>&1 || true)"
assert_has "a non-numeric port is a usage error" "$out" "must be numbers"
out="$(LIVEKIT_API_KEY=testkey1234567890 LIVEKIT_API_SECRET=testsecret-do-not-print-0123456789 bash "$lk/proof.sh" --split --rtc-host rtc.test --connect-ip 127.0.0.1 --https-port "$port" --tcp-port "$port" --udp-port "$port" --turn-udp-port "$port" --browser relay-tls 2>&1 || true)"
assert_has "--split: TURN/TLS is expected on the advertised port, on the RTC host" "$out" "FAIL   turn/tls $port (via the stream split)"
assert_has "--split: 5349 is informational, never a failure" "$out" "INFO   turn/tls 5349 (internal)"
assert_lacks "--split: no failed row for 5349" "$out" "FAIL   turn/tls 5349"
assert_lacks "--split: the turn host is not a second name to resolve or verify" "$out" "turn.rtc.syncgrowth.pl"
assert_has "--split: relay-tls fails clearly when the split does not answer" "$out" "nothing serves TURN/TLS there"

echo
echo "node tests"
(cd "$repo" && node --test deploy/livekit/test/probe.test.mjs) > "$work/node.out" 2>&1
rc=$?
tail -n 12 "$work/node.out" | sed 's/^/  /'
expect "probe helpers (node --test)" [ "$rc" = 0 ]

echo
echo "proof.sh against the real livekit-server on loopback (rendered livekit.yaml.tmpl, TURN/TLS on its own port)"
expect "loopback proof" bash "$here/proof-loopback.sh"

echo
echo "$passed passed, $failed failed, $skipped skipped"
[ "$failed" = 0 ]

#!/usr/bin/env bash
# Local test of deploy/livekit without Docker, root or a network (npm run test:deploy).
#
# 1. install.sh planner: runs it against fake `ss`, `dig`, `docker`, `ip`, `df`, `timedatectl`, `openssl`, `curl`, `id`, `sudo`
#    on an isolated PATH and asserts on what it prints and which commands it ran: dry-run changes nothing, root steps are
#    printed and block --apply, DNS / port / clock / placeholder failures stop it, --apply is idempotent, secrets are never
#    printed, sudo is never called.
# 2. proof.sh failure path: against a closed loopback port it must fail loudly and never print the key pair.
# 3. node tests of the probe helpers (STUN parsing, token shape checked with livekit-server-sdk as the oracle).
# 4. proof-loopback.sh: the real LiveKit binary on loopback (skipped when it cannot be fetched).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lk="$(cd "$here/.." && pwd)"
repo="$(cd "$lk/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT

passed=0
failed=0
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
has() { grep -qF -- "$2" <<< "$1"; }
assert_has() { expect "$1" has "$2" "$3"; }
assert_lacks() { if has "$2" "$3"; then check "$1" 1; else check "$1" 0; fi; }
assert_rc() { expect "$1 (exit $2, want $3)" [ "$2" = "$3" ]; }

# ------------------------------------------------------------------------------------------------ isolated PATH
real="$work/real"
shims="$work/shims"
mkdir -p "$real" "$shims"
for tool in bash sh awk sed grep cat cp mv mkdir mktemp stat install diff cmp date sort tr tail head cut seq timeout dirname basename wc rm printf nproc uname tee env true false test ls chmod readlink hostname sleep uniq xargs; do
  path="$(command -v "$tool" 2> /dev/null || true)"
  if [ -n "$path" ] && [ "${path:0:1}" = "/" ]; then ln -sf "$path" "$real/$tool"; fi
done

shim() { # name  (body on stdin)
  { echo '#!/usr/bin/env bash'; cat; } > "$shims/$1"
  chmod +x "$shims/$1"
}
shim id << 'EOF'
case "$1" in
  -u) if [ -n "${FAKE_UID:-}" ]; then echo "$FAKE_UID"; else /usr/bin/id -u; fi ;;
  *) /usr/bin/id "$@" ;;
esac
EOF
shim sudo << 'EOF'
echo "sudo $*" >> "$FAKE_LOG/sudo.log"; exit 1
EOF
shim sleep << 'EOF'
exit 0
EOF
shim ss << 'EOF'
case "$2" in
  -ltn)
    cat "$FAKE_STATE/ss-tcp" 2> /dev/null
    if [ -e "$FAKE_STATE/up" ]; then printf 'LISTEN 0 4096 141.94.31.211:443 0.0.0.0:*\nLISTEN 0 4096 *:7881 *:*\n'; fi ;;
  -lun)
    cat "$FAKE_STATE/ss-udp" 2> /dev/null
    if [ -e "$FAKE_STATE/up" ]; then printf 'UNCONN 0 0 *:7882 *:*\nUNCONN 0 0 141.94.31.211:3478 *:*\n'; fi ;;
esac
EOF
shim dig << 'EOF'
host="${@: -1}"
awk -v h="$host" '$1 == h {print $2}' "$FAKE_STATE/dns"
EOF
shim ip << 'EOF'
echo "2: ens3    inet ${FAKE_IP:-141.94.31.211}/32 brd 141.94.31.211 scope global dynamic ens3"
EOF
shim df << 'EOF'
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000 1000 %s 1%% /\n' "${FAKE_DF_KIB:-50000000}"
EOF
shim timedatectl << 'EOF'
echo "${FAKE_NTP:-yes}"
EOF
shim curl << 'EOF'
echo "curl $*" >> "$FAKE_LOG/curl.log"; printf 'OK'
EOF
shim openssl << 'EOF'
case "$1" in
  rand) n="$3"; for _ in $(seq 1 "$n"); do printf 'ab'; done ;;
  s_client) printf -- '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n' ;;
  x509) printf 'subject=CN=fake\nissuer=CN=fake\n' ;;
esac
EOF
shim docker << 'EOF'
echo "docker $*" >> "$FAKE_LOG/docker.log"
case "$1" in
  info) exit "${FAKE_DOCKER_INFO_RC:-0}" ;;
  compose)
    shift
    case "$1" in
      version) if [ "${2:-}" = "--short" ]; then echo 2.40.3; else echo "Docker Compose version v2.40.3"; fi ;;
      *)
        while [ $# -gt 0 ]; do
          case "$1" in
            --project-directory) dir="$2"; shift ;;
            --env-file) envf="$2"; shift ;;
            config) [ -f "$dir/livekit.yaml" ] && [ -f "$dir/caddy.json" ] && [ -f "${envf:-/nonexistent}" ] || { echo "stage incomplete" >&2; exit 1; }; exit "${FAKE_COMPOSE_CONFIG_RC:-0}" ;;
            ps) if [ "${FAKE_RUNNING:-0}" = 1 ]; then echo "abc123"; fi; exit 0 ;;
            up) : > "$FAKE_STATE/up"; exit 0 ;;
            restart) exit 0 ;;
          esac
          shift
        done ;;
    esac ;;
esac
EOF

# --------------------------------------------------------------------------------------------------- scenario setup
scenario() { # name -> sets FAKE_STATE FAKE_LOG INSTALL and a happy-path world
  s="$work/$1"
  mkdir -p "$s/state" "$s/log" "$s/install"
  export FAKE_STATE="$s/state" FAKE_LOG="$s/log" INSTALL="$s/install"
  printf 'rtc.syncgrowth.pl 141.94.31.211\nturn.rtc.syncgrowth.pl 141.94.31.211\n' > "$FAKE_STATE/dns"
  printf 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\nLISTEN 0 4096 100.115.111.45%%tailscale0:443 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:8080 0.0.0.0:*\n' > "$FAKE_STATE/ss-tcp"
  : > "$FAKE_STATE/ss-udp"
  unset FAKE_UID FAKE_IP FAKE_DF_KIB FAKE_NTP FAKE_DOCKER_INFO_RC FAKE_COMPOSE_CONFIG_RC FAKE_RUNNING
}
run_install() { # args...
  out="$(PATH="$shims:$real" bash "$lk/install.sh" --dir "$INSTALL" "$@" 2>&1)"
  rc=$?
}
tree_hash() { (cd "$1" && find . -type f -exec sha256sum {} + 2> /dev/null | sort | sha256sum); }
set_env() { sed -i "s|^$1=.*|$1=$2|" "$INSTALL/.env"; }

# ----------------------------------------------------------------------------------------------------------- tests
echo "install.sh"

scenario configured
install -m 600 "$lk/.env.example" "$INSTALL/.env"
set_env ACME_EMAIL ops@syncgrowth.pl
set_env LIVEKIT_API_KEY srk0123456789abcdef
set_env LIVEKIT_API_SECRET 0123456789abcdef0123456789abcdef
run_install
assert_rc "dry run on a healthy, configured host passes" "$rc" 0
assert_has "a healthy dry run says the checks passed" "$out" "0 failed check(s)"
expect_not "a healthy dry run starts nothing" grep -q ' up ' "$FAKE_LOG/docker.log"

scenario dry
# the placeholder ACME email is the one expected failure of an untouched .env.example
run_install
assert_rc "dry run with the untouched .env.example fails only on the placeholder" "$rc" 1
assert_has "dry run names the ACME placeholder as the failure" "$out" "ACME_EMAIL is still a placeholder"
assert_has "dry run is labelled as a dry run" "$out" "Dry run only"
assert_has "dry run states that nothing was changed" "$out" "nothing was changed"
assert_has "dry run shows the files it would create" "$out" "would create $INSTALL/livekit.yaml"
assert_has "root steps list the ufw order, SSH first" "$out" "ufw allow 22/tcp"
assert_has "tailscaled's tailnet 443 is reported as no collision" "$out" "no collision"
assert_has "docker compose config validates the staged render" "$out" "docker compose config: rendered files validate"
assert_lacks "dry run never prints an unreplaced placeholder" "$out" 'unreplaced placeholder'
expect "dry run left the install dir empty" [ -z "$(ls -A "$INSTALL")" ]
expect "sudo was never called" [ ! -e "$FAKE_LOG/sudo.log" ]
assert_lacks "docker up was not run in a dry run" "$(cat "$FAKE_LOG/docker.log")" " up "

scenario root
export FAKE_UID=0
run_install
assert_rc "root is refused" "$rc" 2
assert_has "root refusal explains why" "$out" "refusing to run as root"

scenario dns
printf 'rtc.syncgrowth.pl 104.21.0.1\nturn.rtc.syncgrowth.pl 104.21.0.2\n' > "$FAKE_STATE/dns"
run_install
assert_rc "wrong DNS fails the dry run" "$rc" 1
assert_has "wrong DNS names the proxied record" "$out" "resolves to 104.21.0.1"
assert_has "wrong DNS says to switch the record to DNS only" "$out" "DNS only"

scenario nodns
printf 'rtc.syncgrowth.pl 141.94.31.211\n' > "$FAKE_STATE/dns"
run_install
assert_has "a missing turn record is reported" "$out" "turn.rtc.syncgrowth.pl does not resolve"

scenario wild443
printf 'LISTEN 0 4096 0.0.0.0:443 0.0.0.0:*\n' > "$FAKE_STATE/ss-tcp"
run_install
assert_has "a wildcard 443 listener is a collision" "$out" "port 443/tcp (wss + TURN/TLS on 141.94.31.211 only) is already bound on: 0.0.0.0"

scenario udpmux
printf 'UNCONN 0 0 127.0.0.1:7882 0.0.0.0:*\n' > "$FAKE_STATE/ss-udp"
run_install
assert_has "any holder of the 7882/udp mux port is a collision (it binds the wildcard)" "$out" "port 7882/udp (ICE/UDP mux) is already bound"

scenario v6wild
printf 'LISTEN 0 4096 [::]:7881 [::]:*\n' > "$FAKE_STATE/ss-tcp"
run_install
assert_has "a dual-stack [::] listener counts as a wildcard" "$out" "port 7881/tcp (ICE/TCP) is already bound"

scenario clock
export FAKE_NTP=no
run_install
assert_has "an unsynchronised clock fails" "$out" "clock is not NTP-synchronised"

scenario disk
export FAKE_DF_KIB=100000
run_install
assert_has "low disk fails" "$out" "disk: only 97 MiB free"

scenario ip
export FAKE_IP=10.0.0.5
run_install
assert_has "a PUBLIC_IP that is not local fails" "$out" "is not assigned to any local interface"

scenario nodir
rm -r "$INSTALL"
run_install
assert_has "a missing install dir becomes root step 1" "$out" "1. Create the install directory"
assert_has "the root step is a command for a human" "$out" "install -d -o"
run_install --apply
assert_rc "apply is blocked by pending root steps" "$rc" 3
expect "blocked apply created nothing" [ ! -e "$INSTALL" ]
expect "sudo was never called" [ ! -e "$FAKE_LOG/sudo.log" ]

scenario nodocker
export FAKE_DOCKER_INFO_RC=1
run_install
assert_has "docker access is a root step (usermod)" "$out" "usermod -aG docker"
run_install --apply
assert_rc "apply is blocked while docker is unreachable" "$rc" 3

scenario badcompose
export FAKE_COMPOSE_CONFIG_RC=1
run_install
assert_has "a compose validation failure is reported" "$out" "docker compose config rejected"

echo
echo "install.sh --apply"
scenario apply
run_install --apply
assert_rc "first apply stops at the ACME placeholder" "$rc" 1
expect "the first apply still wrote .env (so a human can edit it)" [ -f "$INSTALL/.env" ]
expect ".env is mode 0600" [ "$(stat -c %a "$INSTALL/.env")" = "600" ]
assert_lacks "the generated API secret is never printed" "$out" "abababababababab"
expect "nothing else was written before the placeholder is fixed" [ ! -e "$INSTALL/livekit.yaml" ]
set_env ACME_EMAIL ops@syncgrowth.pl
run_install --apply
assert_rc "apply succeeds once ACME_EMAIL is set" "$rc" 0
for f in livekit.yaml caddy.json docker-compose.yml .env; do expect "$f was installed" [ -f "$INSTALL/$f" ]; done
assert_lacks "the generated API secret is never printed (second run)" "$out" "abababababababab"
expect_not "rendered livekit.yaml and caddy.json hold no secret" grep -q 'abababababababab' "$INSTALL/livekit.yaml" "$INSTALL/caddy.json"
expect_not "no placeholder is left in the rendered files" grep -qE '\$\{[A-Z_]+\}' "$INSTALL/livekit.yaml" "$INSTALL/caddy.json"
expect "caddy.json routes the TURN host" grep -q 'turn.rtc.syncgrowth.pl' "$INSTALL/caddy.json"
expect "caddy.json binds the public IP on 443, not the wildcard" grep -q '141.94.31.211:443' "$INSTALL/caddy.json"
assert_has "docker compose up was run" "$(cat "$FAKE_LOG/docker.log")" "up -d --remove-orphans"
assert_has "the health probe ran" "$out" "LiveKit answers OK on 127.0.0.1:7880"
before="$(tree_hash "$INSTALL")"
: > "$FAKE_LOG/docker.log"
export FAKE_RUNNING=1
run_install --apply
assert_rc "second apply succeeds" "$rc" 0
expect "second apply changed no file" [ "$(tree_hash "$INSTALL")" = "$before" ]
assert_lacks "second apply restarted nothing" "$(cat "$FAKE_LOG/docker.log")" " restart "
assert_has "second apply reports files unchanged" "$out" "caddy.json unchanged"
set_env ACME_EMAIL other@syncgrowth.pl
run_install --apply
assert_rc "apply after a config change succeeds" "$rc" 0
assert_has "only the service whose file changed is restarted: caddy" "$(cat "$FAKE_LOG/docker.log")" "restart caddy"
assert_lacks "livekit is not restarted for a caddy change" "$(cat "$FAKE_LOG/docker.log")" "restart livekit"
set_env PUBLIC_IP 141.94.31.212
export FAKE_IP=141.94.31.212
printf 'rtc.syncgrowth.pl 141.94.31.212\nturn.rtc.syncgrowth.pl 141.94.31.212\n' > "$FAKE_STATE/dns"
: > "$FAKE_LOG/docker.log"
run_install --apply
assert_has "a PUBLIC_IP change restarts livekit" "$(cat "$FAKE_LOG/docker.log")" "restart livekit"
expect "sudo was never called during apply" [ ! -e "$FAKE_LOG/sudo.log" ]
set_env ACME_CA 'http://insecure.example/'
run_install --apply
assert_rc "a non-https ACME CA is refused" "$rc" 1

scenario sudoscan
grep -nE '(^|[;&|(]|\$\()[[:space:]]*sudo[[:space:]]' "$lk/install.sh" "$lk/proof.sh" "$lk/preflight-readonly.sh" > "$work/sudo-scan" 2>&1
expect "no script executes sudo" [ ! -s "$work/sudo-scan" ]

echo
echo "preflight-readonly.sh"
scenario pre
out="$(PATH="$shims:$real" bash "$lk/preflight-readonly.sh" 2>&1)"
rc=$?
assert_rc "preflight runs without root and without failing" "$rc" 0
assert_has "preflight prints listeners" "$out" "== ss -ltnup"
assert_has "preflight prints docker state" "$out" "== docker ps"
assert_has "preflight says it wrote nothing" "$out" "read-only"
expect "preflight never calls sudo" [ ! -e "$FAKE_LOG/sudo.log" ]

echo
echo "proof.sh (failure path, nothing listens)"
port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
set +e
out="$(LIVEKIT_API_KEY=testkey1234567890 LIVEKIT_API_SECRET=testsecret-do-not-print-0123456789 bash "$lk/proof.sh" --rtc-host rtc.test --turn-host turn.test --connect-ip 127.0.0.1 --https-port "$port" --tcp-port "$port" --udp-port "$port" --turn-udp-port "$port" 2>&1)"
rc=$?
set -e
assert_rc "proof.sh fails when there is no server" "$rc" 1
assert_has "the verdict is FAIL" "$out" "VERDICT: FAIL"
assert_has "the tls rows fail" "$out" "FAIL   tls rtc.test (wss)"
assert_has "TCP 7881 fails clearly" "$out" "ice/tcp $port"
assert_lacks "the API secret is never printed" "$out" "testsecret-do-not-print"
assert_lacks "the API key is never printed" "$out" "testkey1234567890"
out="$(LIVEKIT_API_KEY='' LIVEKIT_API_SECRET='' bash "$lk/proof.sh" --rtc-host rtc.test --turn-host turn.test --connect-ip 127.0.0.1 --https-port "$port" --tcp-port "$port" --udp-port "$port" --turn-udp-port "$port" 2>&1 || true)"
assert_has "a missing key pair is a failed row, not a silent skip" "$out" "LIVEKIT_API_KEY / LIVEKIT_API_SECRET are not set"
out="$(bash "$lk/proof.sh" --bogus 2>&1 || true)"
assert_has "an unknown option is a usage error" "$out" "unknown argument"

echo
echo "node tests"
(cd "$repo" && node --test deploy/livekit/test/probe.test.mjs) > "$work/node.out" 2>&1
rc=$?
tail -n 12 "$work/node.out" | sed 's/^/  /'
expect "probe helpers (node --test)" [ "$rc" = 0 ]

echo
echo "proof.sh against the real livekit-server on loopback"
expect "loopback proof" bash "$here/proof-loopback.sh"

echo
echo "$passed passed, $failed failed"
[ "$failed" = 0 ]

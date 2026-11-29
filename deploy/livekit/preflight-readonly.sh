#!/usr/bin/env bash
# Read-only facts about the VPS before anything is planned or applied (case S-0812). No writes, no sudo, no network beyond DNS.
# A Mac-node task runs it over ssh and the output goes into the decision card:
#
#   ssh ubuntu@141.94.31.211 'bash -s' < deploy/livekit/preflight-readonly.sh
#
# Every section is independent: a missing tool or a permission error prints a note and the script goes on. It reads what a
# normal user can read: what runs (livekit.service, nginx, certbot), who listens where, the readable part of the nginx config
# (only listen / server_name / include / upstream / stream lines: never a whole file) and the unit text with every key,
# secret, token and password value redacted. What needs root (ufw, /etc/livekit, the owner of a socket) is named, not read.
set -uo pipefail

section() { printf '\n== %s\n' "$*"; }
run() { # command...: print it, then its output, never fail
  section "$*"
  if ! command -v "$1" > /dev/null 2>&1; then echo "(not installed: $1)"; return 0; fi
  "$@" 2>&1 || echo "(exit $?)"
}
# redact: values of anything key-like on a unit/config line never leave the host
redact() {
  sed -E \
    -e '/^[[:space:]]*Environment(File)?=.*([Kk][Ee][Yy]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Pp][Aa][Ss][Ss][Ww])/ s/=.*/=<redacted: may hold a secret>/' \
    -e 's/(--(keys|key-file|key|api-key|api-secret|secret|token|password)[= ]).*/\1<redacted: the rest of the line is cut>/'
}

echo "read-only preflight, $(date -u +%Y-%m-%dT%H:%M:%SZ), host $(hostname 2> /dev/null || echo unknown), user $(id -un 2> /dev/null || echo unknown)"
section "os"
{ grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release 2> /dev/null; uname -srm 2> /dev/null; } || true
run nproc
run free -m
run df -h / "$HOME"
run timedatectl
run ip -o -4 addr show
run ss -ltnup

section "processes of the services this plan touches (names only, no command lines)"
if command -v ps > /dev/null 2>&1; then
  ps -eo user:12,pid,lstart,comm 2> /dev/null | grep -E 'COMMAND|livekit|nginx|caddy|tailscaled|dockerd|certbot|containerd' | grep -v grep || echo "(none visible)"
else
  echo "(not installed: ps)"
fi

section "livekit.service (state, binary, unit text with secrets redacted)"
if command -v systemctl > /dev/null 2>&1; then
  printf 'is-active: %s\nis-enabled: %s\n' "$(systemctl is-active livekit 2> /dev/null || true)" "$(systemctl is-enabled livekit 2> /dev/null || true)"
  systemctl show livekit -p User -p MainPID -p ActiveEnterTimestamp -p MemoryMax -p CPUQuotaPerSecUSec -p OOMScoreAdjust -p FragmentPath -p DropInPaths 2> /dev/null || true
  echo "-- systemctl cat livekit"
  { systemctl cat livekit 2> /dev/null || echo "(not readable or no such unit)"; } | redact
else
  echo "(not installed: systemctl)"
fi
for bin in /usr/local/bin/livekit-server "$(command -v livekit-server 2> /dev/null || true)"; do
  [ -n "$bin" ] && [ -x "$bin" ] && { ls -l "$bin" 2>&1; "$bin" --version 2>&1 | head -n 1; break; }
done
ls -ld /etc/livekit 2>&1 || true
{ ls -l /etc/livekit 2>&1 | head -n 10; } || true

section "nginx (version, build, state, readable config lines)"
if command -v nginx > /dev/null 2>&1; then
  nginx -v 2>&1 || true
  nginx -V 2>&1 | grep -oE -- '--with-(stream[a-z_]*(=[a-z]+)?|http_ssl_module|http_v2_module)|--modules-path=[^ ]+' | sort -u | tr '\n' ' ' || true
  echo
else
  echo "(not installed: nginx)"
fi
printf 'is-active: %s\n' "$(systemctl is-active nginx 2> /dev/null || echo unknown)"
nginx_dir=/etc/nginx
if [ -r "$nginx_dir/nginx.conf" ]; then
  echo "-- $nginx_dir/nginx.conf: include and stream lines"
  grep -nE '^[[:space:]]*(include|stream|load_module)[[:space:]{]' "$nginx_dir/nginx.conf" || echo "(none)"
  for f in "$nginx_dir"/conf.d/* "$nginx_dir"/sites-enabled/* "$nginx_dir"/modules-enabled/*; do
    [ -f "$f" ] && [ -r "$f" ] || continue
    echo "-- $f"
    grep -nE '^[[:space:]]*(listen|server_name|include|upstream|stream|proxy_pass|ssl_certificate|load_module)[[:space:]{]' "$f" || echo "(no such lines)"
  done
else
  echo "($nginx_dir/nginx.conf is not readable by this user: nginx -T as root shows the whole config)"
fi
ls -l "$nginx_dir/conf.d" "$nginx_dir/sites-enabled" 2>&1 | head -n 30 || true

section "certbot / certificates"
if command -v certbot > /dev/null 2>&1; then certbot --version 2>&1 || true; else echo "(not installed: certbot)"; fi
printf 'certbot.timer is-enabled: %s\n' "$(systemctl is-enabled certbot.timer 2> /dev/null || echo unknown)"
ls -ld /etc/letsencrypt/live /var/www/letsencrypt 2>&1 || true

run docker --version
run docker compose version
run docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}'
run docker compose ls
section "docker inspect syncrecord-collector-1 (limits it runs with today)"
if command -v docker > /dev/null 2>&1; then
  docker inspect syncrecord-collector-1 --format 'nano_cpus={{.HostConfig.NanoCpus}} memory={{.HostConfig.Memory}} oom_score_adj={{.HostConfig.OomScoreAdj}} restart={{.HostConfig.RestartPolicy.Name}}' 2>&1 || true
else
  echo "(not installed: docker)"
fi
run docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}'
run ufw status verbose
run iptables -S INPUT
section "tailscale (who owns 443 on the tailnet)"
if command -v tailscale > /dev/null 2>&1; then tailscale ip -4 2>&1 || true; tailscale serve status 2>&1 | head -n 20 || true; else echo "(not installed: tailscale)"; fi
section "groups"
id 2> /dev/null || true
section "dns (as seen from this host)"
for name in rtc.syncgrowth.pl turn.rtc.syncgrowth.pl; do
  if command -v dig > /dev/null 2>&1; then printf '%s -> %s\n' "$name" "$(dig +short +time=3 +tries=1 A "$name" 2> /dev/null | tr '\n' ' ')"; elif command -v getent > /dev/null 2>&1; then printf '%s -> %s\n' "$name" "$(getent ahostsv4 "$name" 2> /dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')"; fi
done
echo
echo "end of read-only preflight (nothing was written)"

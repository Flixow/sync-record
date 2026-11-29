#!/usr/bin/env bash
# Read-only facts about the VPS before anything is installed (case S-0812). No writes, no sudo, no network beyond DNS.
# A Mac-node task runs it over ssh and the output goes into the decision card:
#
#   ssh ubuntu@141.94.31.211 'bash -s' < deploy/livekit/preflight-readonly.sh
#
# Every section is independent: a missing tool or a permission error prints a note and the script goes on.
set -uo pipefail

section() { printf '\n== %s\n' "$*"; }
run() { # command...: print it, then its output, never fail
  section "$*"
  if ! command -v "$1" > /dev/null 2>&1; then echo "(not installed: $1)"; return 0; fi
  "$@" 2>&1 || echo "(exit $?)"
}

echo "read-only preflight, $(date -u +%Y-%m-%dT%H:%M:%SZ), host $(hostname 2> /dev/null || echo unknown), user $(id -un 2> /dev/null || echo unknown)"
section "os"
{ grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release 2> /dev/null; uname -srm 2> /dev/null; } || true
run nproc
run free -m
run df -h / /opt
run timedatectl
run ip -o -4 addr show
run ss -ltnup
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
if command -v tailscale > /dev/null 2>&1; then tailscale ip -4 2>&1 || true; tailscale serve status 2>&1 | head -20 || true; else echo "(not installed: tailscale)"; fi
section "install dir and groups"
ls -ld /opt/livekit 2>&1 || true
id 2> /dev/null || true
section "dns (as seen from this host)"
for name in rtc.syncgrowth.pl turn.rtc.syncgrowth.pl; do
  if command -v dig > /dev/null 2>&1; then printf '%s -> %s\n' "$name" "$(dig +short +time=3 +tries=1 A "$name" 2> /dev/null | tr '\n' ' ')"; elif command -v getent > /dev/null 2>&1; then printf '%s -> %s\n' "$name" "$(getent ahostsv4 "$name" 2> /dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')"; fi
done
echo
echo "end of read-only preflight (nothing was written)"

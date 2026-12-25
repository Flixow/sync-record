# LiveKit media server on the VPS

**Status: prepared, not applied.** Nothing in this repository changes a server by itself. This document is written against the
real OVH host as the read-only preflight saw it (Ubuntu 26.04, 6 vCPU, 11.4 GiB, no swap, a native `livekit.service`, nginx, the
collector in Docker, tailscaled). Where a fact could not be read without root it is marked **unknown** and the plan says so.

**The OVH host already has a 443 stream split, wss and a certificate hook** (root capture Z-8213): for it, read "Existing stream
split mode" first. The generic plan (the cards, topology, ports and TLS sections after it) is the topology for a host without
that, and is what `install.sh` plans when it finds no split.

## Existing stream split mode (the OVH host as captured on 2026-11-29)

**This is the plan for the OVH host.** A root capture of the real files (Z-8213, read-only, nothing changed) showed that the host
already does what card 8 below describes: an nginx `stream` block in `/etc/nginx/modules-enabled/60-rtc-stream.conf` listens on
`141.94.31.211:443` with `ssl_preread on` and sends clients that offer ALPN `h2`/`http/1.1` to the http sites on `127.0.0.1:8443`
and everything else (TURN/TLS) to LiveKit on `127.0.0.1:5349` (no PROXY protocol). `sites-enabled/rtc.conf` already serves
`rtc.syncgrowth.pl` (port 80 with the ACME root `/var/www/acme`, and `127.0.0.1:8443 ssl http2` proxying to `127.0.0.1:7880`); one
Let's Encrypt lineage `rtc.syncgrowth.pl` (webroot) is kept fresh by `/etc/letsencrypt/renewal-hooks/deploy/livekit.sh`, which copies
the pair to `/etc/livekit/tls/{fullchain,privkey}.pem` (0640 root:livekit), reloads nginx and restarts LiveKit.

The generic plan of the cards below would have broken that host in four ways: a new http `listen 141.94.31.211:443` collides with
the stream listener (`nginx -t` passes, the reload fails with `bind() ... Address already in use`); `turn.bind_addresses: [public
ip]` makes LiveKit stop listening on `127.0.0.1:5349`, the stream's upstream (reproduced with the real binary: the bound listener
refuses 127.0.0.1, `test/proof-loopback.sh`); a second port-80 server block would shadow the existing `default_server` that serves
the ACME root; a second lineage and hook would duplicate what already works.

`install.sh` therefore **detects the split** (`EXISTING_STREAM_SPLIT=auto`: a `stream` server in `nginx.conf` or
`modules-enabled/*.conf` with `listen <public ip | * | 0.0.0.0>:443` and `ssl_preread on`; `yes` / `no` force it) and plans only
this:

| | Generic plan | Existing stream split mode |
| --- | --- | --- |
| DNS | `turn.rtc.syncgrowth.pl` A record | nothing: the TURN domain is `rtc.syncgrowth.pl` (browsers are told `turns:rtc.syncgrowth.pl:443`) |
| ACME email, certbot | new lineage, new hook | nothing: the existing lineage and hook are kept |
| nginx | ACME block + wss block | nothing: no file, no reload, no `nginx -t` |
| LiveKit config | TURN/TLS bound to the public IP, own certificate | TURN/TLS keeps listening on all addresses, so `127.0.0.1:5349` stays reachable; certificate = the hook's `/etc/livekit/tls/{fullchain,privkey}.pem` (`TURN_CERT_FILE` / `TURN_KEY_FILE` override) |
| Root steps | `acme`, `certs`, `livekit`, `wss` | `livekit` only (`root-steps.sh` refuses `acme`, `certs`, `wss` here), plus the read-only `check` |
| Firewall from outside | 80, 443, 7881/tcp, 7882/udp, 3478/udp, 5349/tcp | 80, 443, 7881/tcp, 7882/udp, 3478/udp (5349 is internal: it is only the upstream of the split) |

A stream listener that the plan would collide with is never planned over: with the mode off (`EXISTING_STREAM_SPLIT=no`) or with
`TURN_ON_443=yes`, the dry run fails with `CONFLICT: this plan would add ... but nginx already has a stream listener on that
address`. `TURN_ON_443=yes` is refused in the mode (the host already has that listener).

### Cards in this mode

- **Card 1** (keep LiveKit, change only its configuration) applies as written, minus the "small addition to nginx".
- **Cards 2 (DNS, ACME email), 4 (certificates), 6 (nginx wss) and 8 (443 relay) do not apply**: the host already has them. No DNS
  record, no `ACME_EMAIL`.
- **Card 3 (ports)** is reduced as the table says; reading ufw / the OVH panel stays a root or panel step and is **unknown**.
- **Card 5 (replace the LiveKit configuration, restart)** is the single root step, `bash ~/livekit-setup/bundle/root-steps.sh
  --run livekit` after its print. It stops if the certificate pair is missing, saves the old config once as
  `livekit.yaml.pre-syncrecord`, installs the new one, `livekit.env` (key pair, 0600) and the limits drop-in (card 7), restarts
  LiveKit once and requires `GET 127.0.0.1:7880/` = `OK` and a TLS handshake on `127.0.0.1:5349`; otherwise it restores the old
  files and restarts again. Calls drop for seconds: do it between sessions.
- **Cards 7, 9, 10** as written; the go-live check is `proof.sh --split` (below).

Reversal: `cp /etc/livekit/livekit.yaml.pre-syncrecord /etc/livekit/livekit.yaml; rm /etc/systemd/system/livekit.service.d/50-syncrecord.conf
/etc/livekit/livekit.env; systemctl daemon-reload; systemctl restart livekit`. Nothing else was touched, so nothing else needs undoing.

Still unknown (needs root; the plan says so instead of guessing): the content of the present `/etc/livekit/livekit.yaml` (it is
replaced whole, the copy is kept), ufw and the OVH-edge firewall, whether the key pair of the old config is used by anything else.

## Decision cards for Daniel

Each card is a decision in product terms: what it is, why, the risk, what happens if the answer is no. They are ordered; later
cards need the earlier ones. **Nobody applies anything before its card is approved.** "Root" steps are run by a human with a root
shell on the VPS (Daniel, or whoever he names; the agents never have root and never ssh there). Every root step first prints what it
would do (`bash root-steps.sh <step>`) and only changes the host with `--run`.

Cards 2, 4, 6 and 8 do not apply in the existing stream split mode (above): the host has what they would add.

### Card 1: Keep the LiveKit that already runs, change only its configuration

- **What:** the VPS already runs LiveKit as a normal system service. We keep it, replace its settings file, give it a key file and
  resource limits, and put the secure web address `rtc.syncgrowth.pl` in front of it with a small, separate addition to the
  existing nginx. We do not install Docker containers for LiveKit and we do not move or rewrite the existing websites.
- **Why:** least change to a machine that serves other things. The ports LiveKit needs (7881, 7882, 3478, 5349) are already in its
  hands. A second LiveKit in Docker would fight it for them.
- **Risk:** low. The only moment calls can drop is the LiveKit restart in card 5 (a few seconds; recordings are not affected).
  Every change is a new file next to the existing ones and is checked before nginx is told to reload.
- **If no:** the alternative is a LiveKit in Docker instead of the system service ("Alternative topology" below). It works, but
  the existing service has to be stopped first, which is a bigger change on the same machine. Without either, there is no call
  in the product; recording is unaffected.
- **Who does root steps:** see each card.

### Card 2: A new DNS name and an email for the certificates

- **What:** Daniel creates a DNS-only (grey cloud) record `turn.rtc.syncgrowth.pl` pointing at `141.94.31.211`, and gives one
  contact email for Let's Encrypt (expiry warnings go there). `rtc.syncgrowth.pl` already points at the VPS and stays as is.
- **Why:** the call needs two secure names: one for the web connection, one for the relay used on restrictive networks. Each gets
  its own certificate.
- **Risk:** none for existing sites. A proxied (orange cloud) record would break it: the name must go straight to the VPS.
- **If no:** no certificate for the relay name; relay over TLS cannot work, and the signalling certificate would be the only one.
- **Root:** no (DNS panel + `ACME_EMAIL` in `$HOME/livekit-setup/.env`).

### Card 3: Open the ports (and check what is closed today)

- **What:** these ports must be reachable from the internet on `141.94.31.211`: `80/tcp` and `443/tcp` (already open, nginx),
  `7881/tcp`, `7882/udp`, `3478/udp`, `5349/tcp`. From outside today 22, 80, 443 and 7881 answer; 5349 is filtered (cause
  unknown). Nothing is changed by this card until Daniel approves; see "Firewall and ports".
- **Why:** media flows over 7882/udp (the normal path), 7881/tcp (when UDP is blocked), 3478/udp and 5349/tcp (relay).
- **Risk:** a wrong firewall edit can lock SSH out. The card lists SSH first and says: do not enable ufw blindly, add only what is
  missing. Whether ufw or the OVH panel firewall is active is **unknown** (needs root / the panel); step 1 of the card is reading it.
- **If no:** calls between people on ordinary home networks may still work (7881/7882 are partly reachable); anyone behind a
  restrictive network cannot join. The go-live check will say which.
- **Root:** yes for ufw; the OVH panel step needs Daniel's login.

### Card 4: Certificates (certbot, two certificates)

- **What:** a root step installs `certbot` if it is missing and issues two free certificates (`rtc.syncgrowth.pl`,
  `turn.rtc.syncgrowth.pl`) through port 80 using a new, additive nginx block that only serves the challenge. Renewal is automatic;
  the web certificate renews with an nginx reload, the relay certificate renews with a LiveKit restart (calls drop for seconds,
  at most once per ~60 days).
- **Why:** browsers refuse plain connections for calls; both names need a certificate.
- **Risk:** low. A failed `nginx -t` puts the files back and reloads nothing. Let's Encrypt rate limits apply: use the staging
  CA once first (`ACME_CA` in `.env`). An expired certificate makes new calls fail until fixed; running calls are unaffected.
- **If no:** no secure signalling address, so no call. acme.sh would do the same job; certbot is chosen because nothing else on
  the host needs a second ACME client and it is a package of the distribution.
- **Root:** yes, step `acme` then `certs`.

### Card 5: Replace the LiveKit configuration and restart it

- **What:** root puts the new `livekit.yaml` in place (the old one is kept once as `livekit.yaml.pre-syncrecord`), adds a key file
  (the API key and secret, generated by `install.sh --apply`, never printed) and a small systemd override with the resource limits
  of card 7, then restarts the service. A failed health check restores the old state.
- **Why:** the current configuration is **unknown** (it is readable only by root); ours binds signalling to loopback and enables
  the relay on its own certificate.
- **Risk:** a restart drops active calls for a few seconds. Do it between sessions. Recordings never depend on LiveKit.
- **If no:** the existing settings stay; we cannot promise the ports, certificates or the key pair the collector needs.
- **Root:** yes, step `livekit`.

### Card 6: The secure web address in nginx (additive)

- **What:** one new nginx file for `rtc.syncgrowth.pl` on `141.94.31.211:443` that passes the WebSocket to LiveKit on
  `127.0.0.1:7880`. No existing site file is edited. Checked with `nginx -t` before the reload; failure puts it back.
- **Why:** the browser connects to `wss://rtc.syncgrowth.pl`; this is how it reaches LiveKit.
- **Risk:** low. nginx reloads gracefully; existing sites keep serving. A name clash with an existing `server_name` is detected
  by the dry run, not discovered by nginx.
- **If no:** no browser connection to LiveKit, so no call.
- **Root:** yes, step `wss`.

### Card 7: Resource limits (who yields when the machine is busy)

- **What:** the collector stays at 4 CPU / 4 GiB as it runs now. LiveKit gets at most 2 CPU and 1 GiB (`CPUQuota=200%`,
  `MemoryMax=1G`, no swap) and is the last process the kernel may kill; the collector is the first.
- **Why:** recording and post-production are heavy; a call of four people is light. If memory runs out, a restarted collector
  resumes uploads; a killed call would be lost.
- **Risk:** the limits are caps, not reservations: 4 + 2 CPU = all 6 cores, so a heavy post job during a take can still slow a
  call. The rule stands: no manual exports or renders during a take.
- **If no:** LiveKit runs without limits and shares the whole machine with the collector.
- **Root:** part of card 5.

### Card 8 (optional, off by default): Relay on port 443 for networks that block everything else

- **What:** browsers are told by LiveKit to use the relay on port **443** whatever we configure (a fixed behaviour of LiveKit
  1.13 and 1.14, verified with the real binaries). Our relay listens on 5349, so only hand-configured clients can use it. To serve it on 443
  too, nginx would route by name: relay name to LiveKit, everything else to the existing sites.
- **Why:** the last 5-10 % of restrictive networks (corporate, hotels) that allow only 443.
- **Risk: high for the existing sites.** This inserts a layer in front of **every** site that listens on 443: each site's `listen`
  line must move to a private port and learn to read the real client address. Needs nginx's stream module. A mistake takes sites
  down. Rollback is the same files in reverse. It is manual and is not in `root-steps.sh`.
- **If no:** the default. Calls work on UDP and on 7881/tcp; networks that allow only 443 cannot use the relay. The go-live check
  reports it as information, not failure.
- **Root:** yes. Recommend deciding after the first real calls, based on who actually fails.

### Card 9: Give the collector its LiveKit settings and redeploy

- **What:** three environment variables go to the collector's secret store: `LIVEKIT_URL=wss://rtc.syncgrowth.pl`,
  `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (values from `/etc/livekit/livekit.env`, moved through the secret store, never chat
  or the repository). `deploy/livekit/collector.env.example` has the names only.
- **Why:** the collector mints the call tokens; without them the page hides the conversation.
- **Risk:** redeploy restarts the collector: do it between sessions.
- **If no:** the collector answers `call_disabled`; recording is not affected.
- **Root:** no (Docker access of the deploy user).

### Card 10: Go-live check from two networks

- **What:** a human runs `proof.sh` from a normal network and from a restrictive one (a phone hotspot is enough). All rows PASS
  on both is the go-live signal. Read-only.
- **Why:** the repository proves the configuration on loopback; only a run from outside proves the real network.
- **Risk:** none. **If no:** we would not know whether the call works for real people.
- **Root:** no.

## Topology

```mermaid
flowchart LR
  B["Browser"]
  subgraph VPS["VPS 141.94.31.211"]
    NG["nginx (existing, root)<br/>80, 141.94.31.211:443<br/>+ rtc.syncgrowth.pl block (new file)"]
    LK["livekit.service (existing, user livekit)<br/>127.0.0.1:7880 signalling<br/>7881/tcp ICE-TCP, 7882/udp media<br/>3478/udp TURN, 5349/tcp TURN/TLS"]
    CB["certbot (two lineages)"]
    CO["collector container<br/>127.0.0.1:8080 (Funnel)<br/>4 CPU / 4 GiB"]
  end
  B -- "wss 443" --> NG --> LK
  B -- "udp 7882" --> LK
  B -. "tcp 7881" .-> LK
  B -. "udp 3478 / tls 5349" .-> LK
  CB -- "http-01 on :80" --> NG
  CB -- "deploy hook: copy turn cert, restart" --> LK
  CO -- "token + room API over wss" --> NG
```

| Component | Role | Files in `deploy/livekit/` |
| --- | --- | --- |
| `livekit.service` (kept) | the SFU and the TURN server | `livekit.yaml.tmpl`, `systemd/livekit-syncrecord.conf.tmpl` |
| nginx (kept) | terminates TLS for `rtc.syncgrowth.pl`, proxies the WebSocket to `127.0.0.1:7880`, serves the ACME challenge on :80 | `nginx/rtc-wss.conf.tmpl`, `nginx/rtc-acme.conf.tmpl` |
| certbot | certificates for the two names | `hooks/*.tmpl`, `root-steps.sh.tmpl` |
| collector | unchanged; gets three variables | `collector.env.example` |
| `install.sh` | read-only plan + bundle writer, no sudo | |
| `preflight-readonly.sh` | read-only facts of the host | |
| `proof.sh` | the go-live check | `proof/` |

**Decision (ADR 0001 D14, amended):** the primary topology keeps the native `livekit.service`. Reasons: it already owns the four
LiveKit ports and runs as its own user; systemd gives the limits with a six-line drop-in; no Docker bridge or published-port
rewriting that bypasses ufw; nginx is already the front door of the host and only needs one additive file.

### Alternative topology: LiveKit in Docker

`docker-compose.alt.yml` runs LiveKit in a container with host networking (same ports, same `livekit.yaml` rendered by
`install.sh`), `LIVEKIT_KEYS` from the setup `.env`, limits 2 CPU / 1 GiB, `oom_score_adj` -500 (deliberately not the node's
default 800 for containers: the call must outlive the collector). It is **not automated**: use it only after the native
`livekit.service` is stopped and disabled by hand (the same ports). nginx, certbot and the cards 2-4, 6, 8-10 are identical. A
`docker compose config` check of the file runs in `npm run test:deploy`.

## Ports

| Port | Proto | Bound to | Used by | Needed from the internet | If closed |
| --- | --- | --- | --- | --- | --- |
| 80 | tcp | `0.0.0.0` | nginx: ACME challenge for two names | yes (already open) | certificates cannot be issued or renewed |
| 443 | tcp | `141.94.31.211` | nginx: `wss://rtc.syncgrowth.pl` | yes (already open) | no signalling |
| 7881 | tcp | `*` | LiveKit ICE over TCP | yes | only UDP media (UDP-blocked clients fail) |
| 7882 | udp | `141.94.31.211` | LiveKit media mux | yes | no media on normal networks |
| 3478 | udp | `*` | LiveKit TURN/UDP | yes | no relay over UDP |
| 5349 | tcp | `141.94.31.211` | LiveKit TURN/TLS (own certificate) | yes | no relay over TLS |
| 7880 | tcp | `127.0.0.1` | LiveKit signalling | **no** (loopback) | wss fails |
| 6789 | tcp | `127.0.0.1` | Prometheus metrics | **no** | no metrics |
| 30000-30199 | udp | local | TURN relay sockets | **no** | nothing (internal hand-over) |
| 8444 | tcp | `127.0.0.1` | only with card 8: existing sites move behind the stream split | no | |

tailscaled holds 443 on the tailnet addresses only (Funnel to the collector); the new nginx block listens on `141.94.31.211:443`,
so the two never meet.

## TLS (certbot)

- Two certificates, two lineages: `rtc.syncgrowth.pl` (nginx) and `turn.rtc.syncgrowth.pl` (LiveKit). They never share a file.
- Challenge: HTTP-01 through the new port-80 block (`nginx/rtc-acme.conf.tmpl`), webroot `/var/www/letsencrypt`. That block names
  only the two hosts and returns 404 for everything else; it never touches the existing sites' port-80 behavior.
- Renewal: certbot's own timer. Deploy hooks (`hooks/deploy-hook-rtc.sh.tmpl`, `hooks/deploy-hook-turn.sh.tmpl`, installed in
  `/etc/letsencrypt/renewal-hooks/deploy/`): the rtc hook runs `nginx -t` and reloads; the turn hook copies the new pair to
  `/etc/livekit/tls/turn/` (root:livekit 0640) and restarts LiveKit only if the files changed (LiveKit reads the certificate at
  start).
- At expiry: nginx keeps serving the expired certificate and LiveKit keeps its loaded one until restart. New browser connections
  fail. Fix the cause (port 80, DNS), run `certbot renew`.
- Test with the staging CA first: `ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory` in `.env`.

## Media encryption

Every browser agrees on its media keys with the server in a DTLS handshake, one per peer connection. LiveKit forwards media between
these connections, so each one is encrypted on its own and the server handles the media in the clear.

From 1.14.0 LiveKit speaks DTLS 1.3 and prefers the hybrid key exchange X25519MLKEM768. There is no setting for it. A browser that
does not offer the group gets X25519 as before; Chromium offers it by default from version 149. Which group a connection really uses
is visible only on the wire, in the `key_share` of the ServerHello: `getStats()` reports the DTLS version and the ciphers, not the
group.

## Firewall and ports

**This card changes nothing.** What to read as root (unknown today):

```sh
ufw status verbose                 # active? default incoming policy? rules?
nft list ruleset | head -100       # or: iptables -S   (if ufw is not the tool in use)
```

and in the OVH panel: *Bare Metal Cloud / VPS / Network / Firewall* (if the VPS sits behind an OVH edge firewall).

Rules that must exist if a default-deny firewall is active (add only what is missing; SSH first; keep one session open; do **not**
run `ufw enable` blindly):

```sh
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 7881/tcp
ufw allow 7882/udp
ufw allow 3478/udp
ufw allow 5349/tcp
ufw allow from 172.16.0.0/12 to 141.94.31.211 port 443 proto tcp   # collector container -> wss://rtc.syncgrowth.pl
```

- Docker bypasses ufw for **published** container ports; LiveKit here is a host service, so ufw does apply to it.
- The last rule is only needed if the collector, from inside its container, cannot reach the public name (it calls the LiveKit API
  over `wss://rtc.syncgrowth.pl`). Test: `docker exec syncrecord-collector-1 sh -c 'wget -qO- --timeout=5 https://rtc.syncgrowth.pl/ || true'` prints `OK`.
- `install.sh` cannot read ufw (root only). The go-live check from outside is the proof.

## Optional: TURN/TLS on 443 (card 8)

Verified with the real `livekit-server` 1.13.11 and 1.14.1: whatever `turn.tls_port` is, the client is told `turns:<turn host>:443`. Port 5349
works for a client that is configured to use it (the proof tests it), but browsers will try 443. To serve it, nginx's `stream`
module splits 443 by SNI (`nginx/stream-turn443.conf.tmpl`, rendered when `TURN_ON_443=yes`):

- the turn name goes to LiveKit on `141.94.31.211:5349` with PROXY protocol v2 (LiveKit then needs `turn.proxy_protocol: true`
  and trusts only `141.94.31.211`; the client address survives, verified; a direct connection without the header is refused);
- every other name goes to the existing sites, which must then listen on `127.0.0.1:8444 ssl proxy_protocol` and take the real
  client address from the header (`set_real_ip_from 127.0.0.1; real_ip_header proxy_protocol;`).

**Risk:** this edits the listener of every existing 443 site and needs `libnginx-mod-stream`. If done wrong, those sites stop
answering. The dry run prints the rendered file and the target `modules-enabled/60-syncrecord-turn443.conf (MANUAL ...)`; apply
in a maintenance window, `nginx -t` first, keep the old files. Off by default.

## Resource budget

Host: 6 vCPU, 11.4 GiB RAM (11671 MiB), no swap. The collector runs with 4 CPUs, 4 GiB and `oom_score_adj` 800 and stays that way.

| Service | CPU cap | Memory cap | Kill order (`OOMScoreAdjust`) | Where set |
| --- | --- | --- | --- | --- |
| collector | 4 CPUs | 4 GiB | +800 (first) | its compose file (unchanged) |
| livekit.service | 200 % (`CPUQuota`, `CPUWeight=500`) | 1 GiB (`MemoryMax`, `MemorySwapMax=0`) | -500 (last) | `systemd/livekit-syncrecord.conf.tmpl` |
| OS, nginx, tailscaled, docker | rest | about 6.4 GiB uncapped (11.4 - 4 - 1) | | |

Caps are not reservations: the CPU caps add up to 6, all cores, and memory caps to 5 GiB of 11.4 GiB. Under CPU contention the
`CPUWeight` favors LiveKit; under memory pressure the kernel takes the collector, then other processes, last LiveKit. For the
Docker alternative the same limits are `cpus: 2`, `mem_limit: 1g` and `oom_score_adj: -500`. `install.sh` checks the sum of
the budget against the host and says so if it does not fit. **Never run an export, a transcript or a render by hand during a
take** (ADR 0001 D11, `POST_HOLD_DURING_TAKE`).

## Runbook

1. **Read-only facts** (no root, no writes) from the Mac node: `ssh ubuntu@141.94.31.211 'bash -s' < deploy/livekit/preflight-readonly.sh`.
   It prints processes, `livekit.service` state and unit text (secrets redacted), `nginx -v`, readable nginx includes, listeners
   per process (`ss -ltnup`), certbot state, `docker ps`, DNS, disk and clock.
2. **Cards 1, 2** (DNS and ACME email).
3. **Dry run**, as the deploy user (never root, no sudo): `bash deploy/livekit/install.sh`. It reads the host, checks DNS, ports,
   the unit, nginx names and the budget, renders everything into a temporary directory, and prints the plan: the files it would
   write, a diff against what is installed (where readable), every conflict it found, and the numbered root steps. A second dry run
   prints the same. It changes nothing.
4. **`bash deploy/livekit/install.sh --apply`**: writes only `$HOME/livekit-setup/.env` (generated key pair, 0600) and
   `$HOME/livekit-setup/bundle/` (0700; includes `root-steps.sh` and `livekit.env` 0600). Stops at the ACME email placeholder.
5. **Card 3** (firewall), then, as root, after each card: `bash bundle/root-steps.sh acme`, check the print, then
   `bash bundle/root-steps.sh --run acme`; then `certs`, `livekit` (between sessions), `wss`. Each step is idempotent.
6. **Card 9** (collector variables), **card 10** (go-live check).

   **Existing stream split mode** (the dry run says `existing stream split mode`): steps `acme`, `certs` and `wss` do not exist
   (`root-steps.sh` refuses them); the whole root part is `bash bundle/root-steps.sh --run livekit`, then `bundle/root-steps.sh check`
   whenever the health of the running service is in question.

### Go-live check

```sh
export LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=...      # the pair; the script never prints them
bash deploy/livekit/proof.sh --expect-ip 141.94.31.211 --browser udp
# with the optional 443 split (card 8) also:
bash deploy/livekit/proof.sh --expect-ip 141.94.31.211 --browser udp,relay-tls --turn-tls-port 443
# in the existing stream split mode (the OVH host): TURN/TLS is on 443 on the RTC host's own name; 5349 is an internal INFO row
bash deploy/livekit/proof.sh --split --expect-ip 141.94.31.211 --browser udp,relay-tls
```

Run it from **two networks**: a normal line and a restrictive one (a phone hotspot, a guest network). Needs `bash`, `curl`,
`openssl`, `node` 22+; `--browser` also needs `npm ci` in the repository and Chrome. It prints one `PASS/FAIL/INFO/SKIP` table and
ends `VERDICT: PASS|FAIL|INCOMPLETE` (exit 0/1/3).

| Row | What it proves |
| --- | --- |
| `dns` | both names resolve to the VPS (not a proxy) |
| `tls <host> (wss)`, `tls <turn host> (turns)` | chain verifies, hostname covered, 20+ days left |
| `signalling health` | `GET /` through nginx answers `OK` |
| `token validation` | a token signed with this key pair is accepted, a forged one refused: the collector's pair matches |
| `signalling join (wss)` | a WebSocket join works over TLS; shows the advertised TURN URLs |
| `turn/tls 5349` | STUN inside TLS to the turn name on its own port answers with the right certificate |
| `turn/tls on 443 (advertised)` | what browsers use; INFO when not served (card 8 off), PASS when the split works |
| `turn/tls 443 (via the stream split)` (`--split`) | required: STUN inside TLS on 443, on the RTC host's name and certificate, through the host's stream split |
| `turn/tls 5349 (internal)` (`--split`) | INFO only: 5349 is the split's upstream on loopback and is not needed from outside |
| `ice/tcp 7881`, `turn/udp 3478` | the ports answer |
| `ice/udp 7882` | no ICMP unreachable (silence is expected; informational) |
| `browser join: udp` | real audio between two participants; selected pair is UDP to 7882 |
| `browser join: relay-tls` | only TURN/TLS offered, relayed candidates forced (needs card 8); FAIL says nothing serves TURN/TLS on 443 |

What it cannot prove: ICE/TCP end to end, and any network it is not run from. The repository tests run the same script against
the real `livekit-server` binary on loopback with the shipped `livekit.yaml.tmpl` (`test/proof-loopback.sh`): that is evidence the
configuration is right, not evidence about the OVH network. `CDP_URL` points `--browser` at an already running Chrome.

## Monitoring

```sh
journalctl -u livekit --since "10 min ago" | grep -E 'ERROR|WARN|starting RTC session|participant closing|ICE candidate pair'
systemctl status livekit nginx
systemctl show livekit -p CPUQuotaPerSecUSec -p MemoryMax -p MemoryCurrent
certbot certificates
curl -s http://127.0.0.1:6789/metrics | grep -E '^livekit_(room|participant)_total'
docker stats --no-stream syncrecord-collector-1
```

(`journalctl` may need root or the `systemd-journal` group.) Repeated joins from one identity are a client in a reconnect loop;
many relay lines mean restrictive networks, not a server fault. Metrics are loopback only and unauthenticated: never bind them wider.

## Upgrade and rollback

Upgrade: read the release notes, change `VERSION` and both checksums in `scripts/fetch-livekit-server.sh` (the e2e suite runs the
same version), compare `livekit.yaml.tmpl` against `config-sample.yaml` of that tag, run `npm run test:deploy`, then replace the
binary on the VPS between sessions and restart `livekit`.

What the swap does (measured with 1.13.11 and 1.14.1, server and browsers on one machine):

- LiveKit ends on SIGTERM only when everybody has left. With nobody connected `systemctl restart livekit` takes about a second.
  During a call the restart waits: the call goes on, people can still join, and after the unit's stop timeout (90 s by default)
  systemd kills the process. The browsers then connect again by themselves, with about a second without sound. After a crash the
  unit's `RestartSec` comes on top and the gap was about eleven seconds.
- Keep the previous binary: the way back is the same swap in the other direction. Do not add a key to `livekit.yaml` that only the
  new version knows while you may still go back: LiveKit does not start with a key it does not know (`field ... not found in type
  config...`).

| To undo | Do | Effect |
| --- | --- | --- |
| the config | `cp livekit.yaml.pre-syncrecord livekit.yaml; systemctl restart livekit` (kept by step `livekit`) | the previous settings |
| the limits and key file | remove `/etc/systemd/system/livekit.service.d/50-syncrecord.conf`, `systemctl daemon-reload`, restart | no caps |
| nginx blocks | delete the two `rtc-syncgrowth-*.conf` files, `nginx -t && systemctl reload nginx` | back to before |
| certificates | `certbot delete --cert-name rtc.syncgrowth.pl` (and the turn one) | removed |
| the call, without touching the server | unset the three `LIVEKIT_*` variables on the collector and redeploy | `call_disabled`; page hides the conversation |
| firewall rules | `ufw delete allow <rule>` | ports closed again |
| everything | the above, then remove the DNS record | state before |

In the existing stream split mode only the first two rows (and the collector and firewall rows if they were done) apply: nothing of
nginx, certbot or DNS was changed, so there is nothing to delete there.

## Facts of the host: confirmed and unknown

Confirmed by the preflight (read-only, as `ubuntu`, 2026-11-29): native `livekit.service` (user `livekit`, `/usr/local/bin/livekit-server`)
listening on `127.0.0.1:7880`, `*:7881/tcp`, `141.94.31.211:7882/udp`, `*:3478/udp`, `*:5349/tcp`; nginx (apt, root) on `0.0.0.0:80`
and `141.94.31.211:443`; tailscaled on 443 of the tailnet addresses only; collector `syncrecord-collector-1` with 4 CPUs, 4 GiB,
`oom_score_adj` 800 on `127.0.0.1:8080`; Docker 29.1.3, Compose 2.40.3; **no Caddy**, no `/opt/livekit`; `rtc.syncgrowth.pl` ->
141.94.31.211; `turn.rtc.syncgrowth.pl` has no record. **Contradicted (earlier assumptions):** the old plan (a Caddy layer-4 front in
Docker on 443) assumed a free 443 and no native LiveKit.

Unknown, needs root (the plan reads them or says so): ufw and OVH-edge state, contents of `/etc/nginx` (the dry run reads what the
deploy user can) and `/etc/livekit`, which process owns which socket, the exact unit file (the preflight prints it with secrets
redacted). `test/fixtures/livekit.service` and `test/fixtures/nginx/` are **assumed** shapes for the tests, not copies of the host.

In the existing stream split mode the capture of 2026-11-29 (root, read-only, Z-8213) replaces the assumed shapes for nginx, the
unit and the certbot hook: `test/fixtures/existing-split/` holds the real files verbatim, and the tests run on them. Facts: nginx
1.28.3; LiveKit listens on `*:5349`, `*:3478/udp`, `*:7881`, `141.94.31.211:7882/udp`, `127.0.0.1:7880`; `livekit.service` has no
drop-in and `MemoryMax=infinity`; the certificate is an ECDSA lineage valid until 2027-02-25; 5349 is filtered from outside;
`turn.rtc.syncgrowth.pl` has no DNS record. Still unknown: `/etc/livekit/livekit.yaml` (unreadable for the deploy user) and ufw.

## Troubleshooting

| Symptom | Likely cause | Look at |
| --- | --- | --- |
| dry run: a port held by something else | another process on a LiveKit port | `ss -ltnup` as root |
| dry run: `server_name` already names the rtc host | an existing nginx block | the file the plan prints |
| dry run: DNS resolves to another address | proxy on, or record missing | DNS panel: grey cloud |
| certbot fails | port 80 closed, DNS not propagated, rate limit | `/var/log/letsencrypt/`, use staging first |
| `existing stream split mode` is not reported but the host has a stream split | the stream is not on `PUBLIC_IP:443`, has no `ssl_preread on`, or is not readable for the deploy user | set `EXISTING_STREAM_SPLIT=yes` after checking `nginx -T` as root |
| dry run: `CONFLICT: this plan would add ... stream listener` | the generic plan against a host that already splits 443 | leave `EXISTING_STREAM_SPLIT=auto` (the split mode adds nothing to nginx) |
| `root-steps.sh --run livekit` stops: no certificate pair | the host's certbot hook has not written `/etc/livekit/tls/` | `ls -l /etc/livekit/tls`, `certbot renew --run-deploy-hooks` as root, or set `TURN_CERT_FILE` / `TURN_KEY_FILE` |
| `root-steps.sh check` or `proof.sh --split`: no TLS answer on 443 or 127.0.0.1:5349 | LiveKit not listening on loopback (a `turn.bind_addresses` restriction), or the stream upstream differs | `ss -ltnp \| grep 5349`; the stream file's upstream |
| `turn/tls 5349` fails, signalling passes | turn record missing or its certificate not copied | `ls -l /etc/livekit/tls/turn` |
| `token validation` 401 | the collector's pair differs from `/etc/livekit/livekit.env` | card 9 |
| `browser join: udp` fails | 7882/udp closed by ufw or the OVH edge | card 3 |
| `browser join: relay-tls` fails | card 8 not applied | by design |
| calls work, mute/remove from the host fail | collector container blocked on its way to the public name | the container check in "Firewall and ports" |

# LiveKit media server on the VPS

The conversation layer ([ADR 0001](adr/0001-conversation-layer.md), D2 and D14) needs a LiveKit server that browsers reach over
the internet. This document describes the server side of that, **prepared and not applied**: everything lives in
[`deploy/livekit/`](../deploy/livekit), nothing in it changes a machine by itself, and every step that needs root, a firewall,
DNS or a secret is a decision card at the end of this page.

Invariant I1 (ADR D1) holds here too: **the media server is a second consumer.** A dead SFU, an expired certificate or a blocked
port ends the conversation, never a recording.

## Topology

```mermaid
flowchart LR
  subgraph Clients
    B1[Browser: recorder + call]
    B2[Browser behind a restrictive network]
  end
  subgraph VPS["OVH VPS vps-4cbde4a3 (141.94.31.211), host networking"]
    direction TB
    TS["tailscaled: tailnet 100.x:443 (Funnel to the collector)"]
    subgraph Caddy["Caddy layer 4 on PUBLIC_IP:443 and :80"]
      MUX{{"SNI router, TLS terminated here"}}
    end
    subgraph LK["LiveKit v1.13.11"]
      SIG["signalling 127.0.0.1:7880"]
      TURN["TURN PUBLIC_IP:5349 (plain, PROXY v2 from PUBLIC_IP only)"]
      MEDIA["ICE/TCP 7881 - ICE/UDP mux 7882 - TURN/UDP 3478"]
    end
    COL["collector container 127.0.0.1:8080"]
  end
  B1 -- "wss://rtc.syncgrowth.pl:443" --> MUX
  B2 -- "turns:turn.rtc.syncgrowth.pl:443" --> MUX
  MUX -- "SNI rtc.*  http/1.1" --> SIG
  MUX -- "SNI turn.*  PROXY v2" --> TURN
  B1 -. "UDP 7882, TCP 7881, UDP 3478" .-> MEDIA
  B1 -- "Funnel (TCP only)" --> TS --> COL
  COL -- "JWT + admin API via the public name" --> MUX
  Caddy -. "ACME HTTP-01 on :80" .-> LE[("Let's Encrypt")]
```

| Piece | What | Where it is defined |
| --- | --- | --- |
| LiveKit | the SFU, with embedded TURN | `docker-compose.yml`, `livekit.yaml.tmpl` |
| Caddy (layer 4) | owns public 443: TLS termination for two hostnames, SNI routing, ACME | `docker-compose.yml`, `caddy.json.tmpl` |
| `install.sh` | renders config, validates, starts; dry run by default | `install.sh` |
| `proof.sh` | real-network proof from any machine | `proof.sh`, `proof/` |
| `preflight-readonly.sh` | read-only host facts for a decision card | `preflight-readonly.sh` |
| collector limits | co-hosting guard for the collector | `collector.override.example.yml` |

Design choices that are not obvious:

- **Host networking, explicit bind addresses.** TURN relays media to the SFU's own public address. Behind Docker's bridge NAT
  that packet never comes back (Docker's DNAT skips traffic that comes from a bridge), so TURN would allocate and then carry
  nothing. Host networking also keeps every socket in the INPUT chain, where ufw works as written (see Firewall).
- **Everything public binds `PUBLIC_IP` explicitly**, never `0.0.0.0:443`. tailscaled owns 443 on the tailnet address (Funnel for
  the collector); a wildcard bind would collide with it. `install.sh` fails when something already holds a conflicting listener.
- **Two hostnames.** `rtc.syncgrowth.pl` (signalling) and `turn.rtc.syncgrowth.pl` (TURN/TLS). Caddy tells the two kinds of
  traffic apart on the one port by the SNI in the TLS ClientHello; with one hostname there would be nothing to route on.
  LiveKit advertises TURN/TLS as `turns:<turn domain>:443` (hardcoded 443), which is why TURN/TLS shares the port at all.
- **Caddy terminates TLS for TURN too** (`turn.external_tls`) and hands LiveKit plain TURN with a PROXY protocol v2 header, so
  TURN sees the real client address (Firefox rejects the proxy's address as `XOR-MAPPED-ADDRESS`). LiveKit accepts that header
  only from `PUBLIC_IP/32`, so a connection straight to 5349 is closed before TURN reads a byte, even with no firewall.
- **Digest-pinned images**: `livekit/livekit-server@sha256:25cd902d...` is v1.13.11, the version `scripts/fetch-livekit-server.sh`
  pins for the e2e tests; `livekit/caddyl4@sha256:9dd09015...` is Caddy v2.11.3 with the layer4 plugin (the image LiveKit's own
  deployment guide uses). Both digests were read from the Docker Hub registry, and both images were pulled and run.
- **No systemd, no timers, no `docker run -d`.** `restart: unless-stopped` is the supervision; certificates renew inside Caddy.

## Ports: who needs what

| Port | Proto | Bound on | Who connects | Open in the firewall? | If it is missing |
| --- | --- | --- | --- | --- | --- |
| 443 | tcp | `PUBLIC_IP` only | browsers (wss signalling) and TURN/TLS clients, split by SNI | yes | nobody can join the call |
| 80 | tcp | `PUBLIC_IP` only | Let's Encrypt validators (HTTP-01) | yes, unless DNS-01 is used | certificates are not issued or renewed |
| 7881 | tcp | all addresses | browsers whose UDP is blocked (ICE/TCP) | yes | that fallback is gone, TURN/TLS carries them |
| 7882 | udp | all addresses | browsers, all normal media (one mux port instead of a range) | yes | media falls back to TCP/TURN: worse quality |
| 3478 | udp | `PUBLIC_IP` only | browsers: TURN/UDP relay and STUN | yes | relay over UDP is gone |
| 5349 | tcp | `PUBLIC_IP`, accepts only `PUBLIC_IP` | Caddy only (plain TURN behind the mux, PROXY v2) | **no** | TURN/TLS on 443 fails |
| 7880 | tcp | `127.0.0.1` | Caddy only (signalling) | **no** | wss fails |
| 6789 | tcp | `127.0.0.1` | you (Prometheus metrics) | **no** | no metrics |
| 30000-30199 | udp | `PUBLIC_IP` | LiveKit's own TURN relay to its own media port (never a client) | **no** | none |

`rtc.use_external_ip: true` makes LiveKit discover its public address with STUN; `rtc.ips.includes` limits candidates to
`PUBLIC_IP/32`, so no tailnet (`100.x`), Docker or IPv6 address is ever advertised to a client. 7881 and 7882 bind all
addresses, including the tailnet one: that is harmless (the tailnet is trusted) but it is why the collision check treats any
holder of those two ports as a conflict.

## TLS and ACME

- **Two certificates**, one per hostname, obtained and renewed by Caddy (ACME, Let's Encrypt by default, `ACME_CA`).
- **HTTP-01 on port 80** is the default: Caddy answers the challenge itself on `PUBLIC_IP:80` (`challenges.bind_host`), nothing is
  proxied. TLS-ALPN-01 is disabled on purpose: it would need Caddy's ACME handler on a port the layer-4 router owns.
- **Where they live**: the named volume `livekit_caddy-data` (Caddy's `/data`: ACME account, certificates, keys, locks). Read it
  with `docker run --rm -v livekit_caddy-data:/data alpine ls -R /data/certificates`. Keep the volume across upgrades: a fresh
  one re-issues, and Let's Encrypt rate limits (5 failed validations per hostname per hour, a handful of duplicates per week)
  turn a retry loop into a lockout. For the first start use the staging CA (`ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory`)
  to see issuance work; browsers do not trust it, so switch to production and recreate the volume afterwards.
- **Renewal**: Caddy checks every few minutes and renews when about a third of the lifetime is left (30 days for a 90-day
  certificate), with retries and backoff. Nothing to schedule. proof.sh fails a certificate with fewer than 20 days left, which
  means renewal is already broken while the old certificate still works: that row is the monitor, run it weekly by hand or from any
  scheduler you already have.
- **At expiry** Caddy keeps serving the expired certificate. New `wss://` connections and TURN/TLS handshakes fail in browsers;
  calls that are already connected keep running on their existing media path until they reconnect; recordings are untouched (I1).
  Fix the cause (usually port 80 closed or DNS changed), then `docker compose restart caddy` forces an immediate attempt.
- **The ACME email** (`ACME_EMAIL`) is the account contact. It is a value Daniel gives (card c); `install.sh` refuses the
  placeholder. Do not rely on expiry emails from the CA.
- **DNS-01 (no port 80) via the Cloudflare API** is the alternative. The stock image has no DNS provider, so it needs a custom
  Caddy build and a scoped API token:

  ```dockerfile
  FROM caddy:builder AS build
  RUN xcaddy build --with github.com/mholt/caddy-l4 --with github.com/caddy-dns/cloudflare
  FROM caddy:2
  COPY --from=build /usr/bin/caddy /usr/bin/caddy
  ```

  In `caddy.json.tmpl` the issuer gets `"challenges": {"dns": {"provider": {"name": "cloudflare", "api_token": "{env.CLOUDFLARE_API_TOKEN}"}}}`
  instead of the `http`/`tls-alpn`/`bind_host` entries, the token (Zone:DNS:Edit on `syncgrowth.pl` only) goes into `.env`, and
  port 80 is not opened. Cost: a locally built image to keep patched, and a DNS-edit secret on the VPS. Not the default because
  the VPS can open one more port more cheaply than it can guard a DNS token.
- **Cloudflare**: both records must be **DNS only** (grey cloud). The proxy answers with its own addresses, terminates TLS
  itself and speaks neither UDP nor TURN. `install.sh` and `proof.sh` both fail a record that does not resolve to the VPS.

## TURN/TLS: why 443, what a proxy sees

Some networks (corporate, hotel, school, mobile carriers) block everything but 80 and 443, or block UDP. WebRTC then needs a
path that looks like HTTPS: ICE/TCP on 7881 is tried first, and TURN over TLS on **443** is the last resort that nearly every
network lets through. 443 is also the one port that cannot be used for anything else on this host's public address, so
the two uses (wss and TURN/TLS) share it:

1. The client opens TCP to `PUBLIC_IP:443` and sends a TLS ClientHello with an SNI (`rtc.syncgrowth.pl` or `turn.rtc.syncgrowth.pl`).
2. Caddy's layer-4 matcher reads the SNI from the ClientHello, before any decryption, and picks the route. An unknown SNI has no
   route and is closed (proof.sh checks this: no certificate is served).
3. Both routes terminate TLS in Caddy. The signalling route restricts ALPN to `http/1.1` (WebSocket upgrades are HTTP/1.1; LiveKit's
   port speaks nothing else) and proxies to `127.0.0.1:7880`. The TURN route accepts no ALPN or `stun.turn`/`stun.nat-discovery`
   and proxies with a PROXY v2 header to `PUBLIC_IP:5349`.
4. The clients that reach LiveKit through TURN carry media as TURN/TLS: STUN-framed packets inside the TLS stream.

What a middlebox sees: a TCP connection to the VPS on 443 and a TLS handshake whose **SNI is visible** (no Encrypted Client
Hello here), so the name `turn.rtc.syncgrowth.pl` tells a filter what it is; the certificate is a normal Let's Encrypt one;
everything after the handshake is encrypted. A plain port filter or an HTTP `CONNECT` proxy that allows 443 lets it through. A
**TLS-inspecting proxy** that substitutes its own certificate breaks TURN/TLS (libwebrtc verifies the server certificate and
there is no click-through); the only cure there is an allow-list entry for the name. Whether a particular corporate network
passes it can only be learned by running `proof.sh --browser relay-tls` from inside it.

## Firewall

ufw is installed but disabled today, and only SSH is public. Enabling it is decision card (b). The order below cannot cut your
SSH session: SSH is allowed **before** the default policy changes and before `ufw enable`; keep the current session open and
open a second one to test before closing it.

```sh
ufw allow 22/tcp                       # first: SSH
ufw allow in on tailscale0             # the tailnet stays reachable (Funnel and tailnet SSH)
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 7881/tcp
ufw allow 7882/udp
ufw allow 3478/udp
ufw allow from 172.16.0.0/12 to 141.94.31.211 port 443 proto tcp   # collector container -> LiveKit admin API, see below
ufw default deny incoming
ufw default allow outgoing
ufw status verbose                      # review the list, then:
ufw enable
```

- **Docker bypasses ufw**: a published port (`-p 443:443`) is rewritten in PREROUTING and forwarded, so it never meets ufw's INPUT
  rules, and `ufw deny 7881` would not stop it. That is the second reason this stack uses host networking: its sockets are
  ordinary local listeners and ufw filters them. If a published port is ever added, filter it in the `DOCKER-USER` chain, not in
  ufw, and bind it to a specific address.
- **The collector reaches LiveKit's admin API through the public name** (`LIVEKIT_URL`, the same `wss://rtc.syncgrowth.pl`): a
  container connecting to the host's own public address arrives on a Docker bridge, which the INPUT chain treats as foreign, so
  with ufw's default deny it needs the explicit rule above (`172.16.0.0/12` covers Docker's default address pools). Check it
  after enabling ufw: `docker exec syncrecord-collector-1 node -e "fetch('https://rtc.syncgrowth.pl/').then(r=>r.text()).then(console.log)"`
  must print `OK`.
- **OVH**: a VPS has no network firewall in front of it unless one was configured in the OVH panel; if there is one, it needs the same
  five lines (80, 443 tcp; 7881 tcp; 7882, 3478 udp). `preflight-readonly.sh` shows what the host itself enforces.
- **IPv6**: no AAAA record exists and the advertised candidates are IPv4 only. `ufw` applies the same rules to IPv6 when
  `IPV6=yes` (the Ubuntu default), so the v6 listeners of 7881/7882 stay filtered.
- `install.sh` cannot read ufw (it needs root): the ufw state is **not** verified by the script. proof.sh from outside is the
  check that the rules really admit the traffic.

## Co-hosting with the collector

One 6 vCPU / 12 GB VPS runs the collector (recordings, uploads, post-production) and the SFU. The SFU at four participants is
small; the collector's post jobs are not.

| Service | cpus | memory (= swap, so no swapping) | `oom_score_adj` | Where |
| --- | --- | --- | --- | --- |
| livekit | 2 | 1 GB | -500 | `docker-compose.yml` |
| caddy | 0.5 | 256 MB | -300 | `docker-compose.yml` |
| collector | 3 | 8 GB | +300 | `collector.override.example.yml` |
| OS, tailscaled, headroom | 0.5+ | about 2.7 GB | | |

Apply the collector limits without touching `docker-compose.example.yml`:

```sh
cp deploy/livekit/collector.override.example.yml /opt/livekit/collector.override.yml
docker compose -f docker-compose.yml -f /opt/livekit/collector.override.yml up -d     # from the collector's directory
```

Under memory pressure the kernel kills the collector first (a restart resumes uploads), never the call. Adjust the numbers
after watching `docker stats` through a normal take. **Never run an export, a transcript or a render by hand during a take:**
the job runner already holds the heavy kinds while a take runs (ADR 0001 D11, `POST_HOLD_DURING_TAKE`, default on), and a manual
run would bypass that guard. A browser tab that sits in a call is also CPU the SFU shares.

## Runbook

Order matters; each step is a card where it needs a human.

1. **Read-only facts** (no root, no writes), from the Mac node: `ssh ubuntu@141.94.31.211 'bash -s' < deploy/livekit/preflight-readonly.sh`.
   It prints `ss -ltnup`, `docker ps`, `docker stats`, `ufw status`, `df`, `timedatectl`, the collector's limits and DNS. The
   design assumptions this confirms are listed in "Facts to confirm" below.
2. **Card (a)**: the root steps (`/opt/livekit`, Docker access).
3. **Card (c)**: the ACME email and the `turn.` DNS record.
4. **Dry run**: `bash deploy/livekit/install.sh` (as the deploy user, never root). It checks DNS, ports, Docker, disk and clock,
   renders the config into a temporary directory, validates it with `docker compose config`, prints a diff of every file it would
   write and the list of root steps. It changes nothing.
5. **Card (b)**: the firewall rules.
6. **Apply**: `bash deploy/livekit/install.sh --apply`. First run creates `/opt/livekit/.env` with a generated key pair
   (mode 0600, never printed) and stops at the ACME placeholder if it is still there; fill in `ACME_EMAIL`, run it again. Re-runs on
   a converged host change and restart nothing; a changed file restarts only the service that reads it. It ends with a health probe
   (LiveKit answers `OK`, the listeners exist, both hostnames present a certificate).
7. **Card (d)**: give the collector its three variables and redeploy.
8. **Card (e)**: the go-live proof from two networks.

### Proof

```sh
export LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=...        # the pair from /opt/livekit/.env; the script never prints them
bash deploy/livekit/proof.sh --expect-ip 141.94.31.211 --browser udp,relay-tls
```

Needs `bash`, `curl`, `openssl` and `node` (22+); `--browser` also needs `npm ci` in the repository and Chrome. It prints one
`PASS/FAIL/INFO/SKIP` table and ends `VERDICT: PASS|FAIL|INCOMPLETE` (exit 0/1/3).

| Row | What it proves |
| --- | --- |
| `dns` | both names resolve to the VPS (not to Cloudflare) |
| `tls ... (wss)`, `tls ... (turns)` | the chain verifies, the hostname is covered, 20+ days left |
| `sni isolation` | an unknown SNI is not served |
| `signalling health` | `GET /` through Caddy answers `OK` |
| `token validation` | a token signed with this key pair is accepted, a forged one refused: the collector's pair matches the server |
| `signalling join (wss)` | a real WebSocket join works over TLS, and the server advertises `turns:...:443` |
| `turn/tls on 443 (SNI mux)` | STUN inside TLS to the TURN name on 443 gets an answer: Caddy, the SNI route and the PROXY v2 hand-over all work |
| `ice/tcp 7881` | the port accepts connections |
| `turn/udp 3478` | a STUN binding request is answered |
| `ice/udp 7882` | no ICMP "port unreachable" (the ICE mux ignores a stranger's STUN, so silence is expected: informational) |
| `browser join: udp` | real audio between two participants in headless Chrome, and the selected candidate pair is UDP to 7882 |
| `browser join: relay-tls` | the same with only TURN/TLS offered and relayed candidates forced, i.e. a network that blocks UDP: the pair is `relay` over `tls` |

What it cannot prove: ICE/TCP on 7881 end to end (a browser cannot be forced off UDP from inside a page; the row proves the port is
open, and a run from a network that really blocks UDP exercises it), and any network it is not run from. Run it from at least two:
a normal home/office line and a restrictive one (a phone hotspot, a guest network, or the corporate network that matters).
`CDP_URL` (for example `http://127.0.0.1:9222`) points `--browser` at an already running Chrome that was started with
`--remote-debugging-port`; otherwise Chrome (`--chrome PATH`, `CHROME` or `google-chrome`) is launched headless and closed.

The same `proof.sh` ran against the real `livekit-server` binary (`deploy/livekit/test/proof-loopback.sh`) and against these exact
templates on loopback with a local CA (`deploy/livekit/test/local-stack.sh`): wss and TURN/TLS shared 443 by SNI, and audio flowed
over TURN/TLS alone. That is evidence the configuration is right, not evidence about the OVH network.

## Monitoring

```sh
cd /opt/livekit
docker compose logs --since 10m livekit | grep -E 'ERROR|WARN|starting RTC session|participant closing|ICE candidate pair'
docker compose logs --since 1h caddy | grep -E 'certificate obtained|renew|error|obtain'
docker stats --no-stream livekit-livekit-1 livekit-caddy-1 syncrecord-collector-1
curl -s http://127.0.0.1:6789/metrics | grep -E '^livekit_(room|participant)_total'
```

- LiveKit logs one `starting RTC session` per join, and `participant closing` with a `reason` when someone leaves. Repeated joins
  from one identity are a client in a reconnect loop (usually an expired token or a blocked UDP path).
- `ICE candidate pair stats` lines say which path a participant ended on (`udp`, `tcp`, relay). Many relay lines mean many
  restrictive networks, not a server fault.
- In Caddy look for `certificate obtained successfully` after first start and `could not get certificate`/`acme` errors
  otherwise (port 80, DNS and rate limits cause nearly all of them).
- **Metrics** are on `127.0.0.1:6789/metrics` (Prometheus text, loopback only because `bind_addresses` is `127.0.0.1`; nothing is
  published). `livekit_room_total` and `livekit_participant_total` count rooms and participants; more series (`livekit_packet_total`
  and friends) appear once media flows: `curl -s :6789/metrics | grep '^livekit_'` during a call lists them. The endpoint has no
  authentication: never bind it beyond loopback without `prometheus.username/password`.

## Upgrade

1. Read the release notes of the new LiveKit version; pick the tag and read its manifest-list digest from Docker Hub.
2. In one commit change: the `image:` digest in `docker-compose.yml`, `VERSION` and both checksums in
   `scripts/fetch-livekit-server.sh` (the e2e suite must run the same version), and `deploy/livekit/livekit.yaml.tmpl` if an option
   changed (compare against `config-sample.yaml` of that tag).
3. `npm run test:deploy`, then `bash deploy/livekit/test/local-stack.sh --browser udp,relay-tls` (Docker, loopback only) before touching the VPS.
4. On the VPS: `bash deploy/livekit/install.sh` (dry run shows the diff), then `--apply`. Do it between sessions: restarting LiveKit
   drops active calls (clients reconnect on their own; recordings are unaffected).
5. Caddy is the same procedure with the `caddyl4` image digest.

## Rollback

| To undo | Do | Effect |
| --- | --- | --- |
| a bad upgrade | put the previous digest back in `docker-compose.yml`, `install.sh --apply` | previous version, certificates kept |
| the whole media layer | `cd /opt/livekit && docker compose down` | LiveKit and Caddy stop, volume and `.env` stay; the call is unavailable, recording is not affected |
| the call, without touching the server | unset the three `LIVEKIT_*` variables on the collector and redeploy | the collector answers `call_disabled`, the page hides the conversation |
| firewall rules | `ufw delete allow <rule>` per rule, or `ufw disable` | ports closed again |
| certificates and account | `docker compose down -v` | **deletes `caddy-data`**: the next start re-issues (rate limits apply) |
| everything | the above, then remove the two DNS records and `/opt/livekit` | back to the state before |

`down` does not touch ufw, DNS or the collector; each of those has its own line.

## Facts to confirm on the host

The design assumes (from earlier research, **not verified from this node**: SSH from here is refused, publickey only on the Mac):
Ubuntu with Docker 29 and Compose 2.40 from apt; 6 vCPU / 12 GB; only SSH public; tailscaled holding 443 on the tailnet address;
ufw installed and disabled; the collector as `syncrecord-collector-1` on `127.0.0.1:8080` behind Tailscale Funnel; `PUBLIC_IP`
assigned to a local interface (not a NAT'd address). `preflight-readonly.sh` prints all of them; `install.sh` re-checks the ones
that matter before it changes anything. Verified from outside, read-only, from a SyncCrew node: `rtc.syncgrowth.pl` resolves to
141.94.31.211 (not to a Cloudflare address); `turn.rtc.syncgrowth.pl` does not exist yet (card c).

## Decision cards for Daniel

Each card is a decision, not a task: what it changes, whether it needs root, how to undo it.

### (a) Root steps on the VPS

- **Effect:** creates `/opt/livekit` owned by the deploy user (`install -d -o ubuntu -g ubuntu -m 0750 /opt/livekit`); if `ubuntu` cannot use
  Docker yet, adds it to the `docker` group (`usermod -aG docker ubuntu`, then log in again). The group membership is root-equivalent on
  that host: skip it if `docker ps` already works for the user.
- **Root:** yes, a human with a root shell runs the lines `install.sh` prints (it never calls sudo).
- **Undo:** `rmdir /opt/livekit` (empty) and `gpasswd -d ubuntu docker`.

### (b) Open the ports (ufw and, if configured, the OVH edge)

- **Effect:** 80/tcp, 443/tcp, 7881/tcp, 7882/udp and 3478/udp become reachable from the internet on the VPS; ufw is enabled with
  default deny incoming (today it is disabled) and the exact order from "Firewall". Nothing but SSH (and the tailnet) listens today, so nothing
  that exists is exposed by this.
- **Root:** yes (ufw); the OVH panel step only if an OVH firewall is configured for the VPS.
- **Undo:** `ufw delete allow ...` per rule or `ufw disable`; remove the OVH rules.
- **Risk:** enabling ufw wrongly can lock SSH out. The order allows SSH first; keep one session open and test a second.

### (c) ACME email and DNS

- **Effect:** Daniel supplies the ACME contact address (goes in `/opt/livekit/.env` as `ACME_EMAIL`), and a DNS-only A record
  `turn.rtc.syncgrowth.pl -> 141.94.31.211` is created in Cloudflare; `rtc.syncgrowth.pl` stays DNS-only (it already resolves to the VPS).
- **Root:** no.
- **Undo:** delete the record. Choice recorded here: a separate TURN name (needed for the SNI split on 443), under `rtc.` so that
  everything belongs to one subtree.

### (d) Give the collector its LiveKit settings (a secret) and redeploy

- **Effect:** the collector's `.env` gets `LIVEKIT_URL=wss://rtc.syncgrowth.pl`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (read from
  `/opt/livekit/.env`; move it through the secret store, never chat or the repository), the collector is redeployed with the
  override file from "Co-hosting", and the conversation appears on the session page.
- **Root:** no (Docker access). Do it between sessions: redeploying restarts the collector.
- **Undo:** unset the three variables and redeploy: the collector answers `call_disabled`; recording never depended on it.

### (e) Go-live check from two networks

- **Effect:** read-only. A human runs `proof.sh --expect-ip 141.94.31.211 --browser udp,relay-tls` from a normal network and from a
  restrictive one (and, once, the collector-container check from "Firewall"). All rows `PASS` on both is the go-live signal; the
  restrictive network's `relay-tls` row is the one that matters most.
- **Root:** no. **Undo:** nothing to undo.

## Troubleshooting

| Symptom | Likely cause | Look at |
| --- | --- | --- |
| `install.sh`: port 443 already bound on `0.0.0.0` | something published or bound the wildcard | `ss -ltnp` ; it must be `PUBLIC_IP:443` only |
| `install.sh`: DNS resolves to another address | Cloudflare proxy on, or record missing | the DNS panel: grey cloud |
| Caddy: no certificate for either name | port 80 closed, DNS not propagated, rate limit | `docker compose logs caddy` ; use the staging CA first |
| `turn/tls` row fails, `signalling` passes | `turn.` record missing or its certificate not issued yet | `tls ... (turns)` row, Caddy log |
| `token validation` 401 | the collector's key pair differs from `/opt/livekit/.env` | card (d) |
| `browser join: udp` fails, `relay-tls` passes | UDP 7882 closed by ufw or the OVH edge | card (b), `ufw status` |
| both browser rows fail, others pass | ICE address wrong (`use_external_ip`), NAT'd `PUBLIC_IP` | `ICE candidate pair stats` in the LiveKit log |
| calls work, mute/remove from the host fail | collector container blocked by ufw on its way to the public name | the container check in "Firewall" |

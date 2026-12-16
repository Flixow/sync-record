# SyncRecord on a blank VPS

Clean start, not a migration. Use fresh keys, certificates, node registration and empty volumes. Old invitations, host links and recordings will not work. Provisioning, DNS, access changes and publishing are separate operator decisions. Do not copy the old host's home, Docker volumes or Tailscale state.

## Host and release

**OVH reference (2026-12-16):** `c78a8a5a0066023d00ca9e4a41d9fc4ef1370c46` on `feat/syncrecord-v1`. The deployment marker and all 622 tracked files matched; no server-only code fixes. This identifies the source, not a byte-identical image. The only functional Compose changes are the limits in [the override](../deploy/collector.override.yml).

Observed Ubuntu 26.04 LTS x86_64, kernel 7.0.0-28-generic. Package versions for comparison, not a request to downgrade:

| Layer | Packages |
|---|---|
| Container | docker.io 29.1.3-0ubuntu4.1, docker-compose-v2 2.40.3+ds1-0ubuntu1, containerd 2.2.2-0ubuntu1.2 |
| HTTPS | tailscale 1.104.7, nginx 1.28.3-2ubuntu1.14, certbot 4.0.0-4, openssl 3.5.5-1ubuntu3.8 |
| Host | systemd 259.5-0ubuntu3.4, openssh-server 1:10.2p1-2ubuntu3.8, git 1:2.53.0-1ubuntu1.2, ufw 0.36.2-9build1 |

Use a public IPv4 assigned directly to the host, working NTP, restricted SSH (TCP 22), and room for captures, exports and model downloads. Reference capacity: 6 vCPU, 12 GiB RAM, 100 GB disk. Enable Docker and tailscaled at boot. The collector runs under Compose (`restart: unless-stopped`), not a separate app unit. The [Dockerfile](../Dockerfile) supplies Node 22 Bookworm, FFmpeg, Python 3 and faster-whisper 1.2.1; no host npm install. The first transcription needs outbound HTTPS and a writable `/models` volume.

Export the approved Git revision with `git archive` into a new empty `~/syncrecord` on the replacement. Record its full SHA alongside the release, outside the build context. Keep project name `syncrecord` stable across upgrades. Do not substitute an unreviewed branch tip. Use the deployment files from this runbook's revision if the release predates them.

## In-page calls: bootstrap before using the installer

The collector and RTC have **different HTTPS front doors**. For recording alone, omit this section and all three collector `LIVEKIT_*` settings. Use [the installer](../deploy/livekit/install.sh) from the pinned source tree, never the older `~/livekit-setup-src`. It assumes a native unit already exists. The [binary fetcher](../scripts/fetch-livekit-server.sh) pins LiveKit 1.13.11 for Linux; the old running binary's version was not independently verified.

### Shared server: preserve the existing ingress

**Do not install the clean-host ALPN fixture over a shared listener.** On OVH, nginx `modules-enabled/60-rtc-stream.conf` inspects SNI first on public TCP 443 and sends PROXY headers upstream:

- `gdziejedza.syncgrowth.pl` → Caddy on loopback 9443. This separate site's migration is outside SyncRecord.
- Other or absent SNI: ALPN h2/http/1.1 → loopback 18443 → 8443 → 7880; otherwise TURN → loopback 15349 → 5349. The 18443 and 15349 listeners consume the PROXY header. Do not send it directly to the final backends.

Preserve the other sites, certificate renewal and routing. Confirm the RTC site, unit, certificate pair and listeners below already exist, then skip to **LiveKit configuration**. If not, have the shared ingress owner integrate them first. Verify all existing routes after changes. Tailnet-only Serve routes 8443 → 8444 and 9443 → 4000 are not the public Funnel; do not reset or reproduce them as collector routes.

### Clean server: dedicated RTC ingress

1. Point the approved RTC hostname's A record directly to the new public IPv4. Check for stale AAAA records. Allow TCP 80/443/7881 and UDP 3478/7882 at both firewalls. Keep 7880, 8443, 5349 and metrics off the public Internet. Tailscale's HTTPS endpoint is not the public-IP nginx listener.
2. Use the [captured files](../deploy/livekit/test/fixtures/existing-split/) as templates, **not** a directory to copy. Replace the old public IP and RTC hostname throughout. Create the `livekit` service user/group, install the verified Linux binary as `/usr/local/bin/livekit-server` and register `livekit.service` from that directory (reload systemd; defer start). Create `/etc/livekit/tls` accessible to the service group.
3. Install nginx with its stream module and Certbot. Start with only the HTTP block of `sites-enabled/rtc.conf` in place of the default site. Serve the ACME challenge from `/var/www/acme`. Obtain a fresh webroot certificate for the RTC name; never copy renewal state. Stage the pair under `/etc/livekit/tls` as in `letsencrypt/renewal-hooks/deploy/livekit.sh` (root:livekit, 0640). Install that executable hook for renewals and enable the Certbot timer.
4. Enable the complete RTC site and `modules-enabled/60-rtc-stream.conf` at nginx top level after the stream module. Bind **only the new public IPv4** on 443. ALPN h2/http/1.1 goes to loopback 8443 (TLS + WebSocket upgrade to 7880); other clients go to TURN/TLS on loopback 5349. No second 443 site. Validate with `nginx -t`, reload and check actual listeners.

### LiveKit configuration

As deploy user, create private `~/livekit-setup` outside the source tree. Copy [the settings template](../deploy/livekit/.env.example) to its `.env` (0600), set `PUBLIC_IP` and `RTC_HOST`, leave the key pair blank. Run `bash deploy/livekit/install.sh` from the pinned tree. Require **existing stream split mode** and no failed checks. Then follow [the split-mode runbook](livekit-server.md#runbook): `--apply` generates the private bundle, the authorized administrator reviews and applies only its `livekit` step. Enable nginx and LiveKit at boot. Verify loopback 7880 returns `OK` and 5349 negotiates TLS.

The native `livekit.service` matches the captured unit except for a comment. Check `livekit.service.d/50-syncrecord.conf`: CPUQuota 200%, MemoryMax 1G, MemorySwapMax 0. The installed environment file was confirmed indirectly via the unit's `EnvironmentFile` and the generated bundle, not read directly. Block external TCP 5349 even if the socket binds all interfaces.

## Collector

In `~/syncrecord` create `.env` mode 0600 using [the variable reference](../.env.example). Generate independent random `TOKEN_SIGNING_SECRET` and `SESSION_CREATE_KEY` (32 random bytes each, hex encoded) directly in a secret store. Never print the resolved Compose config or commit the file. Compose supplies `HOST` inside the container; leave the application port at 8080. For calls, transfer `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` privately from `~/livekit-setup/.env` (the service gets the pair as `LIVEKIT_KEYS` in `/etc/livekit/livekit.env`). Set `LIVEKIT_URL` to the public WSS origin of the RTC hostname, not the collector. No paid integrations required.

### Settings inventory (names only)

| Source | Names |
|---|---|
| `~/syncrecord/.env` | `TOKEN_SIGNING_SECRET`, `SESSION_CREATE_KEY`, `HOST`, `POST_TRANSCRIPT_LANG`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LLM_PROVIDER`, `ANTHROPIC_API_KEY` |
| Compose service overrides | `HOST`, `STORAGE_LOCAL_DIR` |
| Dockerfile and base image | `NODE_ENV`, `HOST`, `PORT`, `STORAGE_LOCAL_DIR`, `PATH`, `MODELS_DIR`, `ASR_COMPUTE_TYPE`, `NODE_VERSION`, `YARN_VERSION` |
| `~/livekit-setup/.env` | `RTC_HOST`, `TURN_HOST`, `PUBLIC_IP`, `ACME_EMAIL`, `ACME_CA`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_CPU_QUOTA`, `LIVEKIT_MEMORY_MAX`, `TURN_ON_443`, `EXISTING_STREAM_SPLIT`, `TURN_CERT_FILE`, `TURN_KEY_FILE` |
| `~/livekit-setup/bundle/livekit.env` → `/etc/livekit/livekit.env` | `LIVEKIT_KEYS` |

Choose `POST_TRANSCRIPT_LANG` for automatic transcripts if needed. Leave optional `LLM_PROVIDER` and `ANTHROPIC_API_KEY` unset: this procedure does not enable paid services. Never restore old `.env` backups, keys or tokens.

### Start and check

```sh
cp docker-compose.example.yml docker-compose.yml
cp deploy/collector.override.yml docker-compose.override.yml
docker compose config --quiet && docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8080/api/health
curl -fsS http://127.0.0.1:8080/api/config
```

Require `ok: true`, `createKeyRequired: true` and a loopback-only host binding. Check the collector limits (4 CPUs, 4 GiB, no swap, OOM score adjustment 800). Named volumes mount at `/data` and `/models`. Never remove them on an upgrade.

## Guest access and handoff

Enroll a **new** node in the intended tailnet. Confirm MagicDNS and HTTPS certificates. For private testing use `tailscale serve --bg 8080`. For approved public access grant the `funnel` node attribute only to the replacement node's tailnet IP, not the whole tailnet. The authorized operator runs `tailscale funnel --bg 8080` and checks `tailscale funnel status`: HTTPS 443, `/` → `http://127.0.0.1:8080`. The argument is the backend port, not 443. Use the **new** reported `ts.net` URL.

From outside the tailnet check `/`, `/api/health` and `/api/config` again. Confirm session creation without a key is refused (403). With a fresh test session verify guest join, mic/camera, upload, playback and transcription. For calls run the [two-network split proof](livekit-server.md#go-live-check) with the new IP and hostname, including UDP and TURN/TLS. Recheck after reboot before distributing links. If exposure checks fail, disable public access with `tailscale funnel --https=443 off`; keep testing locally. For a bad release rebuild the previous approved archive with the same project name, private settings and volumes.

# SyncRecord on a blank VPS

Clean start, not a migration. Use fresh keys, certificates, node registration and empty volumes. Old invitations, host links and recordings will not work. Provisioning, DNS, access changes and publishing are separate operator decisions. Do not copy the old host's home, Docker volumes or Tailscale state.

## Host and release

Use a public IPv4 assigned directly to the host, working NTP, restricted SSH (TCP 22), and room for captures, exports and model downloads. Reference capacity: 6 vCPU, 12 GiB RAM, 100 GB disk. Enable Docker and tailscaled at boot. The collector runs under Compose (`restart: unless-stopped`), not a separate app unit. The [Dockerfile](../Dockerfile) supplies Node 22 Bookworm, FFmpeg, Python 3 and faster-whisper 1.2.1; no host npm install. The first transcription needs outbound HTTPS and a writable `/models` volume.

Export the approved Git revision with `git archive` into a new empty `~/syncrecord` on the replacement. Record its full SHA alongside the release, outside the build context. Keep project name `syncrecord` stable across upgrades. Do not substitute an unreviewed branch tip. Use the deployment files from this runbook's revision if the release predates them.

## In-page calls: bootstrap before using the installer

The collector and RTC have **different HTTPS front doors**. Rebuild the single-name RTC split below for calls. For recording alone, omit this section and all three collector `LIVEKIT_*` settings. The [installer](../deploy/livekit/install.sh) assumes a native unit already exists; it does not provision a blank machine.

1. Point the approved RTC hostname's A record directly to the new public IPv4. Check for stale AAAA records. Allow TCP 80/443/7881 and UDP 3478/7882 at both firewalls. Keep 7880, 8443, 5349 and metrics off the public Internet. Tailscale's HTTPS endpoint is not the public-IP nginx listener.
2. Use the [captured files](../deploy/livekit/test/fixtures/existing-split/) as templates, **not** a directory to copy. Replace the old public IP and RTC hostname throughout. Create the `livekit` service user/group, install the verified Linux binary as `/usr/local/bin/livekit-server` and register `livekit.service` from that directory (reload systemd; defer start). Create `/etc/livekit/tls` accessible to the service group.
3. Install nginx with its stream module and Certbot. Start with only the HTTP block of `sites-enabled/rtc.conf` in place of the default site. Serve the ACME challenge from `/var/www/acme`. Obtain a fresh webroot certificate for the RTC name; never copy renewal state. Stage the pair under `/etc/livekit/tls` as in `letsencrypt/renewal-hooks/deploy/livekit.sh` (root:livekit, 0640). Install that executable hook for renewals and enable the Certbot timer.
4. Enable the complete RTC site and `modules-enabled/60-rtc-stream.conf` at nginx top level after the stream module. Bind **only the new public IPv4** on 443. ALPN h2/http/1.1 goes to loopback 8443 (TLS + WebSocket upgrade to 7880); other clients go to TURN/TLS on loopback 5349. No second 443 site. Validate with `nginx -t`, reload and check actual listeners.
5. As deploy user, create private `~/livekit-setup` outside the source tree. Copy [the settings template](../deploy/livekit/.env.example) to its `.env` (0600), set `PUBLIC_IP` and `RTC_HOST`, leave the key pair blank. Run `bash deploy/livekit/install.sh` from the source directory. Require **existing stream split mode** and no failed checks. Then follow [the split-mode runbook](livekit-server.md#runbook): `--apply` generates the private bundle, the authorized administrator reviews and applies only its `livekit` step. Enable nginx and LiveKit at boot. Verify loopback 7880 returns `OK` and 5349 negotiates TLS.

## Collector

In `~/syncrecord` create `.env` mode 0600 using [the variable reference](../.env.example). Generate independent random `TOKEN_SIGNING_SECRET` and `SESSION_CREATE_KEY` (32 random bytes each, hex encoded) directly in a secret store. Never print the resolved Compose config or commit the file. Compose supplies `HOST` inside the container; leave the application port at 8080. For calls, transfer `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` privately from `~/livekit-setup/.env` (the service gets the pair as `LIVEKIT_KEYS` in `/etc/livekit/livekit.env`). Set `LIVEKIT_URL` to the public WSS origin of the RTC hostname, not the collector. No paid integrations required.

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

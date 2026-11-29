# existing-split fixture

The files of the OVH host as the read-only capture of case S-0812 (Z-8213, 2026-11-29) printed them, verbatim: nothing in them is
secret (no key, no token; the livekit.yaml itself was unreadable and is NOT here).

- `nginx.conf`, `modules-enabled/`, `sites-enabled/rtc.conf`: nginx with the 443 stream split (ssl_preread on 141.94.31.211:443,
  ALPN h2/http/1.1 -> 127.0.0.1:8443 wss, anything else -> 127.0.0.1:5349 = LiveKit TURN/TLS) and the wss vhost + port-80 vhost.
  `modules-enabled/50-mod-stream.conf` is a symlink to `/usr/share/nginx/modules-available/mod-stream.conf` on the host; here a file
  with that module's one line.
- `livekit.service`: the unit (no drop-in, no limits).
- `letsencrypt/renewal/rtc.syncgrowth.pl.conf`, `letsencrypt/renewal-hooks/deploy/livekit.sh`: the existing lineage and the hook
  that copies the pair to `/etc/livekit/tls/{fullchain,privkey}.pem`, reloads nginx and restarts LiveKit.

The tests copy the tree into a sandbox and rewrite `/etc/livekit` to the sandbox's directory, like they do for `../livekit.service`.

# Fixtures of the deploy tests

- `preflight-existing-host.txt`: the real output of `preflight-readonly.sh` on the OVH VPS (2026-11-29, read-only, as `ubuntu`).
  The tests answer `ss`, `ip` and `dig` from it, so the planner is exercised against the listeners that really exist there.
- `livekit.service`: an ASSUMED unit text of the native livekit.service. The real one is not readable without root and was
  not read yet (the new preflight reads it, secrets redacted); this one has the usual shape, `--config /etc/livekit/livekit.yaml`.
- `nginx/`: an ASSUMED nginx tree with the Ubuntu include layout and one existing site on `141.94.31.211:443`. The real
  `/etc/nginx` is not known; the tests only need the shape (`include conf.d/*.conf`, an existing 443 listener).
- `existing-split/`: the REAL nginx (stream split on 443, rtc site), certbot renewal conf and deploy hook, and `livekit.service` of the
  OVH host, verbatim from the root capture of 2026-11-29 (Z-8213). `run.sh` copies them into each split-mode sandbox (rewriting
  `/etc/livekit` to the sandbox). Only the `livekit.yaml` content and ufw are unknown there.

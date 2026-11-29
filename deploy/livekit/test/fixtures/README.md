# Fixtures of the deploy tests

- `preflight-existing-host.txt`: the real output of `preflight-readonly.sh` on the OVH VPS (2026-11-29, read-only, as `ubuntu`).
  The tests answer `ss`, `ip` and `dig` from it, so the planner is exercised against the listeners that really exist there.
- `livekit.service`: an ASSUMED unit text of the native livekit.service. The real one is not readable without root and was
  not read yet (the new preflight reads it, secrets redacted); this one has the usual shape, `--config /etc/livekit/livekit.yaml`.
- `nginx/`: an ASSUMED nginx tree with the Ubuntu include layout and one existing site on `141.94.31.211:443`. The real
  `/etc/nginx` is not known; the tests only need the shape (`include conf.d/*.conf`, an existing 443 listener).

# ADR 0001: The conversation layer (LiveKit) around the local recording

Status: accepted for implementation (S-0812). Supersedes the "optional call" note in README for everything below.

## Context

SyncRecord records every participant locally (OPFS, resumable upload) and has done so since v1. The conversation itself used to happen in a separate tool: two links, two windows, and a screen shared in two places. PR #6 added an optional LiveKit call that publishes *clones* of the recorder's tracks. It was off by default, joined only after the recording setup, could not be moderated, and was never run on a real network.

Goal: the conversation is a first-class part of the product. One link, one page; the host runs the room (admits, mutes, removes, locks, starts and stops takes); the recording stays exactly as reliable as before.

## Decisions

### D1. The local double-ender stays the master; the call is a second consumer

Invariant I1: **a call failure, a mute, a leave, a removal from the call or a dead media server never stops, delays or alters a recorder.** The call only ever publishes `MediaStreamTrack.clone()`s. Recorders read their own tracks. This is tested (e2e: recorded audio/camera intact after mute, camera-off, leave, and with the LiveKit server killed mid-take). Amended by D17: raw tracks are never changed by the call; a studio track is an addition beside them.

Server-side recording (LiveKit egress) is not part of this change. It is a documented later safety net (see D12).

### D2. One SFU room per session, tokens minted by the collector

Room `sr-<sessionId>`, identity = participant id. The collector mints HS256 JWTs with `node:crypto` (no LiveKit runtime dependency for tokens); `livekit-server-sdk` stays a devDependency used as the verifying oracle in tests.

The collector also talks to LiveKit's admin API (Twirp over HTTP, `roomAdmin` JWT signed per request) for **mute** and **remove**. This lives in `src/server/livekit-admin.ts` behind a small interface (`CallAdmin`) so unit tests can inject a fake and e2e runs against the real binary.

Call tokens are issued only to `active` participants of a session that has not ended. Default token TTL is 120 s (it is only needed to connect or reconnect; the client asks again). A removed participant can therefore reuse a cached token for at most that long; the collector closes the gap with an enforcement sweep (D6).

### D3. Participants, seats and statuses

`ParticipantStatus`: `waiting | active | left | removed` (`src/shared/protocol.ts`).

- A **seat** is an `active` participant. `MAX_PARTICIPANTS = 4` is the number of seats, not the number of joins ever (that was the old bug: seats were never freed).
- `MAX_JOINS_PER_SESSION = 24` bounds all joins ever (a leaked link cannot create unbounded participant records). `MAX_WAITING = 8` bounds the lobby.
- Seats are freed by: host removal, the participant pressing "Leave the session" (only offered when nothing of theirs is still uploading), and **abandonment**: an `active`, non-host participant with no declared track, no event stream and `ABANDON_MS` (5 min) since they were last seen is treated as `left` when a seat is needed. The host never abandons.
- Participant ids stay unique for the life of the session (`p<n>-<slug>` where n counts all joins).
- A participant who left or was removed keeps their recorded tracks in the session and manifest (`ManifestParticipant.status`). One with no tracks at all is omitted from the manifest.
- Cap 4 is a decision of the product owner (laptop load: each participant runs recorders plus the call). It is one constant.

### D4. Lobby, lock and invite policy

- `settings.lobby` (default **on**, env `LOBBY_DEFAULT=off` to change the default): a join through the invite link creates a `waiting` participant. They get a participant token that allows only: read the session view, open the event stream, leave. Everything else answers 403 `not_admitted`. The host sees waiting people in the roster and admits or denies them (`/admit`, `/deny`). Admission needs a free seat (else 409 `session_full`).
- `settings.locked` (default off): no new joins (409 `session_locked`), including holders of valid invite links, and including a person who left the lobby, was denied or was removed earlier (they join as a new participant, see D6). A participant who was admitted and left (their own participant token, `POST /rejoin`) can always come back.
- Invite token TTL is separate from the participant token TTL: `INVITE_TTL_HOURS` (default 168 = 7 days; participant tokens keep `TOKEN_TTL_HOURS` = 72 and slide). The host's invite card shows "Works until <date, time>". The invite token is re-issued on each host visit, but the older links stay valid until their own expiry, so renewing does not shorten or extend a link already sent. The invite stays multi-use; the lobby and the room lock, not single-use links, are the controls against a leaked link (a host that shares one link with a panel of guests must not have to mint one per guest). An invalid or expired link (`join.invalid`) tells the user to ask the host for a fresh one.
- Lobby notification and admission: the host is told about people waiting by a top banner "<name> wants to join · Let in · Deny", a count in the page title and an optional chime. After admission the guest joins the conversation automatically. Deny, and Leave in the lobby, ask for confirmation.
- Rate limits (in memory, per collector process, `RATE_LIMIT=on` by default): per client address and per session. Defaults: join 10 per minute per address and 30 per 10 minutes per session; call-token 30 per minute per participant; create-session 10 per hour per address. 429 `rate_limited` with `Retry-After`. The client address is the socket address, or the left-most `X-Forwarded-For` entry only when `TRUST_PROXY=on`. Limits are a class in `src/server/rate-limit.ts` with injected time, tested without sleeping.
- Startup warns when the collector is reachable from outside (`HOST` is not loopback) and `SESSION_CREATE_KEY` is unset, because anybody could then create sessions and burn the host's LiveKit minutes.

### D5. Host-controlled takes

State machine in the collector (persisted in `SessionRecord.takes`):

```
idle --host: POST /take/start--> recording(n) --host: POST /take/stop--> idle
recording(n) --session end--> idle (take n gets endedAtMs)
```

`take/start` while recording → 409 `take_running`; `take/stop` while idle → 409 `no_take`; both → 409 `session_ended` after the end. Each change broadcasts `{type:"take"}`.

Client behaviour (contract for `Room`):

1. Participants **ready** in the conversation: the pre-join screen (guests) or the devices popover (host) opens the microphone and, optionally, the camera; there is no consent step and no headphones step (D10). A participant who is `ready` (`missingToStart` is only the microphone) **starts recording automatically** on the `take` event with state `recording`, for every take. The take is one click for the host. There is no "Start recording" button outside a running take: in setup a ready participant sees "You are ready: your recording starts by itself when the host starts a take".
2. A participant who is not ready (no microphone) or who stopped their own recording mid-take sees the banner below; a guest who comes through the pre-join screen while a take runs starts by itself as soon as they are in. A participant who stopped their own recording mid-take sees a banner "A take is running. You are not recording" (no ticking time: the take card holds the one clock) with the list of what is missing and a **Start recording** button (a late start; late join of a running take is a normal path, not an error). The host's roster shows who is not recording.
3. The take stops for everyone on `take` event `idle` (`EndReason: takeStopped`). The session and the call go on; the participant returns to the setup state with devices re-opened. A participant can still stop their own recording while a take runs, with the secondary button "Stop my recording only" (with confirmation: it stops only that person's tracks, the take goes on), and start again with the banner's Start recording.
4. The screen picker needs each person's own click (browser rule). A participant who is sharing in the call when a take starts is recorded from that same share (D8); one who is not sees "Share screen" as before.
5. `End session for everyone` stays a separate, final host action. It also stops a running take. It lives in the host controls of the Takes card as a secondary button with a confirmation; a host on a call-only device also gets the take controls and End session.

6. **Nothing is being recorded (the host is told).** A take starts only on the host's click (or by auto take), so a host who sits ready and talks can believe the session records. Client only; no change in the collector, the take controller, the recorders or the uploader. The decisions are pure functions in `src/web/lib/not-recording.ts` (and `take-bar-view-model.ts`); the views draw. Only the host on a device that records is ever told; a guest sees none of it, in the lobby or in the session, and a host on a call-only device keeps the existing texts (no chip: that device is not recorded and says so already).
   - **Chip**, top left of the stage where the REC chip sits: while no take runs (before the first take and between takes) a steady, neutral chip (a hollow ring, no pulse, not red) says "Nothing is being recorded. Press "Start take" to start." It is replaced by the REC and take chips when a take runs and sits beside "Takes finished: n" between takes.
   - **Banner** in the stage's toast stack: when the host is ready (microphone open) and no take runs and his microphone has carried speech for **60 s** within a sliding window of **180 s**, it says "You are speaking, but nothing is being recorded", with a "Start take" button (the same action as the toolbar's) and a close button. Speech is a one-second bucket in which any reading of the level monitor reaches **-40 dBFS** (the level policy's -50 is the floor of any sound; -40 is a voice at normal distance and stays clear of keyboards and room noise); the call mute does not matter, since a take records the raw microphone. It goes away when a take starts. After a dismissal it stays away **5 min** (nothing is counted meanwhile), then needs another 60 s of speech to return; it shows **twice at most** (first time and one return) until a take starts, which forgets all of it. The readings come from the existing level monitor on the already open microphone stream (never a second capture, never a recorder); the monitor now also runs for a ready host who has no conversation and no take.
   - **Leaving**: ending the session, "Leave the session" and closing or reloading the tab ask first (the confirmation, or the browser's own prompt for the tab) when the session holds no recording ("Nothing has been recorded in this session.") or fewer than **60 s** in total ("Only n s have been recorded in this session."). The total is the sum of the takes this page saw end plus the running one; a page that opened after takes had already finished cannot know it and does not warn. A host who opened the session and closes it at once is not warned: the warning needs him to have been ready for at least **30 s**.
   - The numbers live in `NOT_RECORDING_RULE`; the e2e suite shortens them with `localStorage["syncrecord.notRecordingRule"]` (a JSON object of the changed numbers).

Manifest: `takes: [{number, startedAtServerMs, endedAtServerMs}]` is additive; `schemaVersion` stays 1. Post-production does not need it; it is provenance and lets the editor group segments by take later.

### D6. Moderation

All host-only (`host_only` otherwise). Routes in "API" below.

- **Mute**: asks LiveKit to mute the participant's published microphone (`MutePublishedTrack`). Mute-all mutes every non-host participant. A participant can unmute themselves (standard "mute" semantics; there is no forced silence). The recording is unaffected (I1). When a single mute answers `muted: []` the response carries an optional `skipped: "not_in_call" | "mic_off"` and the host sees a notice ("<name> is not in the conversation" / "<name>'s microphone is already off"). Roster rows show whether a person is in the conversation and muted; this is read from the host's own conversation connection (client side, no roster field), so it is shown only while the viewer is in the conversation.
- **Remove**: status `removed`, seat freed, LiveKit participant removed, event stream closed after a final `you` event. The removed client stops its own recorders with `EndReason: removed` and **still uploads what it has** (the data was recorded with consent; losing it would destroy the host's material). Their token no longer opens the call, declares tracks or sends status; `PUT data`, `finalize` and `trackState` of already declared tracks keep working.
- **Enforcement sweep**: for `TOKEN_TTL` after a removal the collector lists the LiveKit room's participants every 5 s and removes any removed identity that reappeared with a cached token. Only runs while a removal is recent; no polling otherwise.
- **Lobby/lock**: D4.
- **Not built, by decision**: forced silence ("don't let them unmute"), per-participant volume, kick-and-ban. There is no ban. A participant who is stored in a browser and is `left` before ever being admitted (left the lobby), denied by the host, or removed can open the join form again from the invite link: they join as a **new** participant (new id, new token). The old record stays; their old local recordings stay uploadable through the old token only while that still applies. The lobby and the room lock are the control: a denied or removed person who has a valid invite link and passes the lobby can come back, and the host can deny again, lock the room or turn on the lobby. UI wording per state: "You left the waiting room" with "Ask to join again" for a lobby leaver, "The host did not let you in" for a denied person, "You were removed" for a removed one.

### D7. The conversation does not need the recording setup (O8)

Two entry paths on the room page, both reach the call with one click:

- **Recorded participant** (Chromium desktop, the existing support check passes): the pre-join screen asks for the microphone (and camera) on landing and shows the picture and the level; one click joins, and the call is joined by itself once the person has a seat (a guest in the lobby joins when admitted). Devices stay open in the lobby. The call uses the setup preview tracks (clones), as before.
- **Call-only participant** (the recording support check fails: Safari, Firefox, phone, no OPFS): the room page no longer refuses them. They get the conversation card only, with their own `getUserMedia` capture **with echo cancellation, noise suppression and auto gain on** (there is no recording to protect), and a notice that this device cannot be recorded and to open the link in Chrome or Edge on a computer to be recorded. They occupy a seat, are marked `call only` in the roster (`RosterEntry.callOnly`), and cannot start a take. The host sees a hint naming the call-only participants who will not be recorded. The page still checks `RTCPeerConnection`; without it the old "not supported" screen stays.

### D8. Screen share is decoupled from takes (one picker, one capture)

`Room` owns a `screenStream` independent of recorders: `shareScreen()` works any time the conversation is running (take or not), opens the picker once, the call publishes a clone, and if a take is running (or starts later) a screen recorder is fed from another clone of the same stream. `stopSharing()` stops the stream: the call unpublishes, the recorder (if any) ends its segment. Per-share segments (`screen-N.webm`, one scene each in post-production) are unchanged: one segment per recorder run. A share that spans a take boundary produces one segment per take. The Share screen button is hidden when the browser has no `getDisplayMedia` (phones).

### D9. Echo and level policy (O10)

- Recording mic stays **raw** (`echoCancellation:false`, `noiseSuppression:false`, `autoGainControl:false`): the master recording is never processed.
- **Headphones toggle ticked** (optional, pre-set from the device names, never required) → the call publishes a clone of the raw track (as in PR #6).
- **Toggle not ticked or unanswered** → the call publishes a *separate* capture of the same device with echo cancellation, noise suppression and auto gain **on**, so remote voices do not re-enter the call. Chromium may share or ignore constraints between two captures of one device; the client therefore checks `track.getSettings().echoCancellation` of the **recorded** track after both captures exist. If the recorded track turned out processed, the processed call capture is dropped, the participant is joined muted and told to use headphones. The recorded track's actual settings already go into the manifest.
- **Live quiet-mic warning**: a level monitor (`src/web/lib/level-policy.ts`, pure, tested) watches the recorded mic during the conversation and the take. States: `silent` (below -60 dBFS for 6 s while the call mic is unmuted), `quiet` (the person speaks in at least 3 of the last 8 seconds, at least 6 of them fully observed, and the raw peaks of those speech seconds stay under -46 dBFS; it ends when a speech second reaches -42 dBFS or after 60 s without speech, not in a pause), `clipping` (peaks above -1 dBFS in 3 of the last 10 s), else `ok`. The room page shows one short, dismissible warning per state change. It never changes the recording.
  - **Amended (S-1138).** The first rule (speech present, every peak under -32 dBFS for 8 s) fired for a built-in laptop microphone without headphones while the other side heard the person well. The raw mic has no auto gain: a voice at a normal distance peaks around -40 to -30 dBFS there, while the call's processed capture lifts it by about 30 dB (measured in Chromium: -36 dBFS raw arrives near -5 dBFS), and the rule's own -40 dBFS was what the "nothing is recorded" banner calls a voice at a normal distance. The raw mic also hears the others from the speakers, which the rule counted as quiet speech of the person. So: without headphones the monitor reads the call's echo-cancelled capture too and a second is the person's speech only when that capture peaks above -40 dBFS (with headphones or no call, when the raw peak is above -50 dBFS, as before: lower would let steady room noise count as a voice); the threshold is -46 dBFS, under which post-production's lift brings up the room with the voice; only fully observed seconds are judged (timers throttled in a hidden or covered window or a busy page read only part of the audio) and at least 6 of the 8 must be; a pause does not end the warning (listening to the others would otherwise end it and bring it back at every turn, past a dismissal); and with no microphone to read for longer than the policy's 3 s gap (a recorder that stopped on a storage error and no microphone back) the state returns to `ok` instead of keeping the last warning. The warning still judges the recorded mic, which is the product: the call is levelled by its auto gain, the recording is not; its copy now says so ("Your voice is very quiet in the recording." / "W nagraniu mówisz bardzo cicho.").

### D10. Upload vs call bandwidth (O4)

A pure policy (`src/web/lib/upload-policy.ts`) decides per moment: `full | trickle | paused`.

- Not recording, or no call connected → `full`.
- Take running and call connected → `trickle`: the call keeps its uplink. Data is safe in OPFS either way.
  - **Amended (S-1160).** The first trickle paced each track on its own at 96 KiB/s in 4 MiB batches: a participant with a camera and a screen sent two or three line-rate 4 MiB bursts every 43 s, with no shared limit. Now all recordings of a participant share one budget (`UploadBudget`): 256 KiB requests taken in order from one token bucket that fills at the budget rate (at most one request ahead), so the uplink sees short, evenly spaced requests. The budget starts at 96 KiB/s and follows the call's own WebRTC statistics, read every 2 s while trickling (`Call.uplinkSample`): +16 KiB/s per free sample up to 192 KiB/s, halved (not below 32 KiB/s) when a video sender reports `qualityLimitationReason = bandwidth` or the round trip of the selected candidate pair is more than 100 ms above the lowest of the last 30 samples. Requests at full speed are 1 MiB.
  - **Also S-1160, the same goal (less load on each participant):** the call sends one layer per picture (`simulcast: false`), the camera's clone scaled to 960x540 at 25 fps with LiveKit's h540 bitrate and a screen at h1080fps15 (never the `original` preset); the screen is captured at most 1920x1080 at 15 fps; video is recorded as H.264 in Matroska where the browser has an H.264 encoder (hardware on most machines), else VP8 (no VP9); the room no longer runs its whole `notify` for every recorded chunk and upload request (progress is shown at most once a second); the studio worker shows the plain camera until its model gives a first mask, repeats the last picture to the call when its input goes quiet for 300 ms, and keeps its camera source across takes.
- LiveKit connection quality `poor` or `lost`, or `navigator.connection.saveData` → `paused` until quality recovers.
- The browser storage refuses writes (chunks wait in memory) or has under 10 minutes of room at the measured recording rate → `full`, whatever the call: only the upload frees room (S-1139).
- Take ends → `full` immediately, with the roster showing each participant's upload progress so the host knows when it is safe to end the session.
- The server never enforces the policy; it only receives what the client sends.

### D11. Post-production CPU guard (O12, part)

While any session has a running take, the job runner **holds** the heavy kinds (`conform`, `transcribe`, `render`, `shorts`, `thumb`) in `queued` with stage `waiting for the take to end` and releases them when no take is running (config `POST_HOLD_DURING_TAKE`, default on). Light kinds and jobs already running are not touched (a running job keeps its `POST_NICE`). Reason: the SFU and the post jobs share one VPS.

### D12. Server-side safety copy (egress): not built

Only designed. LiveKit egress is a separate service with Redis and ≥4 CPU/4 GB per instance recommended; it re-encodes audio to stereo Opus. It would add `source: "server"` tracks to the manifest (conform already handles several tracks per participant). Needs a host decision (hosting and cost) and a card. Left as an optional later slice.

### D13. Copy

The old wording that sent people to another tool ("share this link in your call", a named call app) is replaced everywhere (home page, invite card, README, i18n en+pl): this page *is* the conversation. "Join the conversation", "Start take" etc. An i18n key-parity test already exists and stays.

### D14. Server side (OVH): prepared, not applied (amended after the read-only preflight of the real host)

The first version of this decision (a Docker compose with LiveKit plus a Caddy layer-4 front owning 443) assumed an empty host. The
preflight showed otherwise: a native `livekit.service` already holds 7880 (loopback), 7881, 7882, 3478 and 5349, nginx owns 80 and
`141.94.31.211:443`, tailscaled holds 443 on the tailnet addresses, and there is no Caddy. D14 is therefore amended, not replaced:

- **Primary topology: keep the native `livekit.service`.** Only its configuration changes (a `livekit.yaml` without secrets, the key
  pair in an `EnvironmentFile`, a systemd drop-in with `CPUQuota`/`MemoryMax`/`OOMScoreAdjust`). LiveKit in Docker
  (`docker-compose.alt.yml`) stays documented as an alternative, not automated.
- **nginx is the front door and is only extended**: one additive server block for `rtc.syncgrowth.pl` on `PUBLIC_IP:443` proxying the
  WebSocket to `127.0.0.1:7880`, one additive port-80 block for the ACME challenge. No existing file is edited; `nginx -t` gates every reload.
- **TLS: certbot**, two lineages (`rtc.` for nginx, `turn.rtc.` for LiveKit) with deploy hooks. TURN/TLS listens on 5349 with its own
  certificate. LiveKit advertises `turns:<turn host>:443` regardless of `tls_port` (verified with 1.13.11), so serving TURN/TLS on 443
  is an OPTIONAL, off-by-default nginx `stream` + `ssl_preread` split with PROXY protocol v2; it rewires every existing 443 site and is a manual, separately approved step.
- **Resources:** the collector keeps 4 CPU / 4 GiB / `oom_score_adj` 800; LiveKit is capped at 2 CPU / 1 GiB with `oom_score_adj` -500.
- **Nothing is applied by the repository.** `install.sh` is a dry run by default, never uses sudo and only writes a key file and a bundle
  in the deploy user's home; everything that touches the host is in `root-steps.sh`, run by a human with root after each decision
  card. Ports, DNS, firewall, certificates, the LiveKit restart and the nginx reload are decision cards for Daniel (`docs/livekit-server.md`).
- **Amendment (root capture of the OVH host, Z-8213): the host already splits 443.** An nginx `stream` with `ssl_preread` on
  `141.94.31.211:443` sends ALPN h2/http/1.1 to the http sites on `127.0.0.1:8443` and everything else (TURN/TLS) to LiveKit on
  `127.0.0.1:5349`, and nginx, a certbot lineage (`rtc.syncgrowth.pl`) and a deploy hook already serve wss. The additive plan above
  would have collided with it (a second `listen 141.94.31.211:443` fails on reload with `bind()`; `turn.bind_addresses` on the
  public IP would stop LiveKit listening on `127.0.0.1:5349`). `install.sh` now detects the split (`EXISTING_STREAM_SPLIT=auto`) and
  plans only the LiveKit step: TURN domain = the RTC host, TURN/TLS unrestricted on 5349, the hook's certificate files, no DNS, ACME
  or nginx change; the old plan against a stream listener is a dry-run `CONFLICT`. The 443 relay of this host needs no card 8.

### D15. Guest join track: link, name, one click (amends D3 and D7)

Daniel's decision (D-8bdd65a592): the guest's path is the invite link, a name, one click, the browser's permission prompt, and the call. The app shows no consent box and no recording notice; the invite link informs the guest and joining through it is the recording basis. The manifest keeps `consentVersion`, now `CONSENT_VERSION = "2026-12-link-notice"`.

- **Ready means the microphone.** `missingToStart` is `["mic"]` at most. The headphones answer is an optional toggle (`yes | no | unset`, pre-set from the device names, the person's choice wins); `unset` and `no` route the call through the processed microphone as the old "skipped" did. The speaker-bleed test stays an optional action in the setup card.
- **Pre-join screen** (`prejoin-view.ts`, state in `lib/prejoin.ts`): name, camera preview, microphone and camera select, a level meter, the headphones toggle and one button, "Join" or "Ask to join" (from `GET /join-info`). The page asks for the devices on landing, so the picture and the meter work before the click. The streams are released on join; the choice (device ids, camera on or off, headphones) is handed to the `Room` in memory, which opens the devices again. A guest in the lobby sees the same device panel (`lobby-devices`) and the devices stay open until admission.
- **Auto join.** A guest who came through the pre-join screen joins the call by itself once they have a seat, and a guest who waited in the lobby when admitted. A page reloaded later does not (no handoff): the click stays, which also keeps the browser's autoplay rules out of the picture. A ready guest who comes in while a take runs starts recording by itself (`syncTakeStart`); `attempted` marking keeps a manual stop final. A page reloaded in the middle of a take with the microphone already allowed resumes recording by itself (a new segment): nothing in the app gates it any more.
- **Auto take.** `settings.autoTake` (default **on**, env `AUTO_TAKE_DEFAULT=off`; a session saved without the setting is normalised to off) is carried out by the host's `Room`: when it is on, no take ever ran (`take.number === 0`) and a second person has a seat, it calls `startTake()` once (`autoTakeDue` in `take-controller.ts`). It counts seats, not call members, so it does not depend on LiveKit. The host switches it in the people panel (`setAutoTake`). A host who is not on the page starts nothing: the first take then waits for the host's click.
- **Not touched:** the recorders, the call path and the clock handshake (D1 to D2 stand), the device setup layout (J4: a toolbar popover since the stage) and the call UI.

### D16. The call family is Liquid Glass (a skin, no new contract)

The stage, the pre-join screen and the lobby are drawn as one family: dark pictures fill the stage and every control is a glass layer above them. It is CSS only (`src/web/styles.css`) over the same DOM: no tile is ever moved, the test ids and the `aria-label` state stay, the recorders and the call path are untouched, and the CSP (`style-src 'self'`) is kept (no inline style, no `<style>`). The scope is `data-call="true"` on the shell, set by `room-view.ts` (stage, lobby, left, removed, loading) and `prejoin-view.ts`; it flips the colour and glass tokens, so light rules read the tokens and the light pages and the editor are unchanged. What is reproduced, what a browser cannot do, the measured contrast and the cost of the blur are in `docs/liquid-glass.md`. One rule is contractual for later work: **a surface that can sit on a playing video (name chips, notices, REC pill, take chip, status chips, presenter bar, pin) must not use `backdrop-filter`**: set `--glass-filter: none` and `--glass-tint: var(--glass-dark-tint-video)`, as the list in `styles.css` does. A blur over live video is re-rendered every frame and halved the frame rate on a software-rendered GPU. The toolbar, the drawer and the popovers blur.

### D17. The shared virtual studio: a studio track is an addition, the raw tracks stay untouched (amends D1, S-0866)

**The rule.** The call never changes a raw track, and neither does the studio. Daniel's answer to Q-3068: a *studio* track is an **addition** beside the raw one, never a replacement. While the host has a studio on, each recording participant's browser makes a second camera recording, `kind: "studio"`, next to the raw camera recording. The raw recorder is the same recorder, with the same constraints and the same file as without the studio; it reads the camera track as before and never depends on the studio. A studio that is slow, broken or off cannot stop, delay or alter it (I1 holds).

**What the studio is.** The host picks one of five studios (`loft`, `library`, `terrace`, `nightclub`, `gallery`) or none (plain tiles) as a session setting (`SessionSettings.studio`, `PATCH /settings`, event `settings`). Each participant, the host included, sits on one of five seats (`ParticipantRecord.seat`, `POST /seat`, the roster carries it). The collector owns the seats: a participant who becomes active gets the seat they had if it is free, else the lowest free one (join order); a pick of a seat another active participant holds is refused with 409 `seat_taken`; a person who leaves frees the seat at once; the choice is stored with the session and survives a reload. A session saved before the studio existed loads with no studio.

**The picture.** Everybody sees each person cut out of their own camera and placed over the picture of their seat (1280 x 720 WebP, five studios x five seats, original work rendered in code by `scripts/studios/render.mjs`, listed in `THIRD_PARTY.md`). The cut-out is a local model in the browser, no green screen and no network call: MediaPipe Selfie Segmentation (`selfie_segmenter_landscape`, float16, 256 x 144 input, Apache-2.0) run by `@mediapipe/tasks-vision` 0.10.21 on the CPU WebAssembly backend inside a dedicated worker. One compositor (a worker, `OffscreenCanvas`) feeds both the call and the studio recording. The call publishes clones of the studio track instead of the camera clone; with the studio off or fallen back the published picture is the camera, as before.

**Policy change.** The page policy gains `'wasm-unsafe-eval'` in `script-src` and nothing else: `script-src 'self' 'wasm-unsafe-eval'`. WebAssembly compilation needs it; it does not allow `eval` or inline script. Everything is served from this origin: the worker is a hashed file of the build (a classic worker, built as IIFE because the MediaPipe loader uses `importScripts`), the loader, the `.wasm` and the `.tflite` are hashed assets under `/assets/`, with MIME types `application/wasm` and `application/octet-stream`. No CDN, no inline script and no `blob:` worker, so `worker-src` needs no change. The model is 250 kB, the WebAssembly file 9.6 MB (3 MB compressed); both are fetched only by somebody whose session has a studio, and cached immutably.

**Track naming.** `TrackKind` gains `"studio"`. A studio track is declared with `studio: {id, seat}` (required for the kind and refused for the others); the manifest track carries `studio` besides the usual start (`startClientMs`, `startServerMsEstimated`) and stop (`endClientMs`, `endReason`) fields. The collector file is `studio.webm`, then `studio-2.webm` for further segments, as for every kind. The studio recorder is a separate `TrackRecorder` kept out of the take's recorder list, so presence, the "recording" badge, `canLeave` and the take logic are those of the raw recorders only. A change of the studio or the seat during a take ends the studio segment and starts the next one. `schemaVersion` of the manifest stays 1: the field is additive. The collector, the remux and the post pipeline accept sessions with and without a studio track; `ProjectStore.create` builds the project from the raw tracks only and a studio track that is still uploading never holds it back. Sessions without a studio track are read as before.

**Fallback order.** The studio gives up in this order and the raw recording is never part of it: (1) the studio recording lowers its frame rate (30 to 15 fps), (2) the studio recording stops, (3) the studio in the call turns off for that participant (their published picture is the camera again). A step is taken after four seconds of sustained overload (the worker busy at 85 % or more, a quarter of the camera frames lost, or the main thread blocked 60 % of the time), never twice within five seconds; after a minute of calm the level goes back up one step, except out of step 3, which needs the participant to press "Try the studio again". A fault of the pipeline itself (the model does not load, the drawing surface is lost, a browser without the needed APIs) goes straight to step 3. The participant gets a notice in words, the participant's roster entry carries `studioFallback: {level, reason}` (`POST /status`), and the host sees a notice naming the participant. The state machine is `src/web/lib/studio-fallback.ts`.

**Where it runs.** The studio needs insertable streams (`MediaStreamTrackProcessor` and `MediaStreamTrackGenerator`), which Chrome and Edge have. A browser without them reports the `unsupported` fallback: the person is in the call with the plain camera. A call-only device never records, so it has no studio recording.

**Measured (S-0866).** `tests/e2e/studio-load.spec.ts` (run with `STUDIO_MEASURE=1`) on the repo e2e setup: Chrome 156, a CPU-only VPS with a software GPU that other jobs also loaded, a fake 20 fps camera, 30 s window after a 6 s warm-up, 2 and 4 participants, studio off and on. Raw camera file: with 2 people 20.0 fps, p95 frame interval 51 ms, 0 to 1 lost frames off; 19.9 fps, 51 ms, 3 lost on. With 4 people the machine is already saturated without a studio (7.6 fps, p95 499 ms off; 7.9 fps, p95 450 to 500 ms on): the studio did not make the raw recording worse. The model takes 18 to 26 ms per frame at 2 people and 59 ms at 4, drawing 20 to 30 ms and 63 ms, so on this machine the worker is 77 to 99 % busy and the fallback chain runs (studio recording down to 15 fps, then off, then the call studio off); at 4 people it reaches `call-off` within seconds. Main thread busy 7 to 9 % off and 16 to 18 % on (2 people), 10 to 15 % off and 17 to 21 % on (4 people). Real devices with a GPU are unmeasured.

**Not decided here.** Blur and the person's own background and the microphone path (D9) are other changes. The editor scene that reads the studio track is D18.

### D18. The studio as a scene of the episode: a look, a gap rule, an export (amends D17, S-0866)

Daniel's answer to Q8: the studio is live in the call **and** in the finished episode as a scene of the editor, the raw camera tracks stay untouched, and one can go back to plain tiles.

**The project knows the studio tracks.** `ProjectStore.create` makes a `kind: "studio"` source of every studio track that is `ok` (`ProjectSource.studio = {id, seat, cameraId}`), beside the camera, microphone and screen sources. A studio track that is still arriving holds the project back like any other track (`tracks_pending`), so a project is complete when it is made; one that failed is skipped and the camera shows in its place. `cameraId` is the camera source of the same person whose recording overlaps the segment for the longest time (`cameraOfSegment`), so a segment belongs to one take; no overlapping camera gives `null` and the segment is never shown. The segment is placed on the timeline like every source (`startServerMsEstimated`, `offsetMs`), and its drift is the camera's, not a measurement of its own: the container length of a variable frame rate file is only good to about a frame and the picture is made from the camera's own frames, on the camera's clock. The episode's length is still that of the camera, microphone and screen recordings. A project made before this, or of a session without studio tracks, has no studio source, so it opens, previews and exports exactly as before (no scene carries a `look`).

**How a studio scene is modelled.** A scene gains an optional `look`: `"studio"` (each person as recorded in the studio, over their seat) or `"plain"` (the raw camera tiles). It is a property of a scene beside its layout and picture, not a layout of its own, so every layout, the speaker-led switching and the manual choices keep working with either look. The plan has `params.look` for the whole episode and an override `look` per fragment; `setLook` sets the whole episode and drops the looks chosen for single fragments in one history step, a fragment switch is `addOverride({s, e, look})`, both undoable with the rest of the plan. An absent look is the studio in a project that has studio recordings and nothing in one that has none: the server fills it in when it resolves the scenes (`withDefaultLook`), so a new project of a session recorded with the studio opens in the studio look, and the preview and the export read the same resolved scenes. The studio picture of a camera is a source of its own in the preview and the render (`studioLookId`, `<camera>#studio`), 1280 x 720 whatever the camera is; a person with no studio recording is drawn from the raw camera in a studio scene.

**The gap rule.** The studio look of one camera is the raw camera with each studio segment laid over it while the segment's *window* lasts (`studioWindow`: the segment on the frame grid with one frame taken off each end, because the first and last frame of a variable frame rate recording are the least certain). Everywhere outside every window, which is a late studio start, a fallback step to off, the gap between two segments after a studio or seat change, an early end, or a person who never had the studio, the **camera** shows. The camera is always underneath, so there is never a black frame, a held frame or a jump; a window that does not hold a frame is not shown. The camera is cropped to the studio picture's shape, so the tile does not change shape at the edge of a window. A stretch where the camera stands in for the studio and lasts 500 ms or more is told in words for the fragment (`lookNotices`, the layout panel's scene list and the timeline's selection, PL and EN, in a `role=status` region); shorter ones (the frame or two a window gives up at each end of a segment) are not a gap. Only the cameras a scene really draws are named (`shownCameraIds`: a solo scene draws one picture). A plain fragment has no notice. A blurred background behind a studio look stays the plain colour, as behind a name card.

**Sync.** Studio files are conformed with the same retiming as every other video (`videoTimelineFilter`): the start offset, the drift of the camera, then a constant frame rate by timestamp, so a recording of 11 to 30 fps shifts nothing, and a studio file has no audio. Audio is untouched by this change: the episode's sound is the microphone tracks as before. **Where a studio segment starts against its camera (S-0866).** The studio picture lagged the person's camera, and so the sound, by 100 to 150 ms (measured with a flash and a click in the same instant, exports at 20 and at 10 frames a second: the studio flash trailed the plain one by +100 to +133 ms and by +67 ms). Cause: the content of a recorder's file begins with the first frame it is given, not at its `start` event, and the two recordings differ in how far the two are apart. A studio frame is cut out of a camera frame and went through the segmentation and the drawing before the recorder had it (about 100 to 150 ms), while the project placed the file by its start event. Rule: a studio track declares `cameraOffsetMs`, how far into the camera file its first frame lies, in milliseconds of the camera's own clock, the difference of the timestamps of the two files' first frames (the studio frame keeps the timestamp of the camera frame it came from). The studio worker holds the studio recording's output closed until the recorder has started, so the first frame it writes is the first frame of the file, and works out the camera recording's first frame from the frames it saw around the recorder's start call (by capture time, on the frame grid when it lost some). The project places the segment at `camera.offsetMs + cameraOffsetMs / camera.rate` (`studioOffsetMs`), so a late segment, a second one after a seat or studio change, and a drifting camera are placed by the same rule; without the figure, or when it is more than 3 s from where the start times put the segment, the start time stands (as before). Raw recorders, their constraints, files, start times and manifest fields are unchanged, and the D18 gap rule is as it was.

**What export does.** `layoutVideoGraph` receives the studio files of the cameras that a scene shows in the studio look (`studio`, never opened for a plain scene or a project without studio recordings). Per studio look it conforms the camera once, crops it to 1280 x 720, and lays each segment over it with one `overlay=eof_action=pass:enable='between(t, window)'`; the result goes through the same cut, split and scene composition as a plain camera, so a studio scene is composed by the same tile engine as the preview. A camera drawn both plain and as a studio look is split from one input. The raw files and the studio files are only read, never modified, re-encoded in place or deleted; `dropIntermediates` removes proxies as before. The shorts' previews and thumbnails (`short-preview`, `thumbnail-frame`) pass no studio files and draw the plain camera, and a render cut from segments (a short or a clip) opens none either, so a short is exported as it was checked. The preview of a studio look is the 16:9 studio picture (the camera cropped to its shape first) that the tile crops, as the render does, so a 4:3 camera is framed the same in both.

**Preview.** The preview plays the camera proxy under each studio segment's proxy and shows a studio picture only while its window holds the instant and it has a frame ready, so a segment that is still seeking never shows black or a stale frame: the camera stands in (`data-via` says which is on screen). Both read the same `studioWindow`.

**UI.** Look controls exist only in a project with a studio recording: the whole episode (Studio, Plain tiles; `aria-pressed`) in the layout panel, a Look column in its scene list, a Look field in the timeline's selection editor and a "How people look" entry in the picture lane's context menu. The notice is text in the same places. No consent text and no recording notice (the call's rule is unchanged).

**Not decided here.** A studio scene rebuilt from the seat picture when the studio file is lost (the camera is shown instead), studios in the shorts, and an old project learning of studio tracks recorded for it (it would be a new project).

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[room view] --> R[Room: setup, take, share, policies]
    R --> REC[TrackRecorder -> OPFS -> Uploader paced by upload-policy]
    R --> CALL[Call: clones, call-only capture]
  end
  CALL <-- WebRTC / TURN-TLS 443 --> SFU[(LiveKit)]
  R <-- REST + SSE --> COL[Collector]
  REC -- PUT data --> COL
  COL -- JWT, admin API: mute, remove, sweep --> SFU
  COL --> SES[(session.json: participants, settings, takes)]
  COL --> POST[Post jobs held during a take]
```

## API (collector)

Existing routes are unchanged except where noted. All under `/api/sessions/:sid`.

| Route | Who | Notes |
| --- | --- | --- |
| `GET /join-info` | invite token | `{lobby}`: whether a join will wait for the host (the pre-join button says "Ask to join"); 409 `session_ended` |
| `POST /join` | invite token | creates `waiting` (lobby) or `active`; 409 `session_locked`, `session_full`, `join_limit`, `lobby_full`; rate limited. Always a new participant (also for someone who left the lobby, was denied or was removed earlier: new id, new token) |
| `GET /` | any participant incl. waiting/removed | `SessionView` (`you`, `settings`, `take`, `seatsUsed`) |
| `GET /events` | any participant incl. waiting | new events `settings`, `take`, `you`; roster built per recipient |
| `POST /call-token` | `active` only | 403 `not_admitted` / `removed`; rate limited |
| `POST /seat` | `active` | `{seat}` (0 to 4) → `{seat}`; 409 `seat_taken` when another active participant holds it; 400 `invalid_field` |
| `PATCH /settings` | host | also `{studio?: StudioId \| null}` (the studio of the session; `null` is plain tiles); 400 `invalid_field` for an unknown id |
| `POST /tracks` | `active` | `kind: "studio"` is a fourth kind and requires `studio: {id, seat}`; every other kind refuses the field (400 `invalid_field`) |
| `POST /leave` | participant | status `left`, seat freed |
| `PATCH /settings` | host | `{lobby?, locked?, autoTake?}` → `{settings}` |
| `POST /take/start`, `POST /take/stop` | host | → `{take}` |
| `POST /participants/:pid/admit` / `deny` / `remove` | host | → `{participantId, status, seatsUsed}` |
| `POST /participants/:pid/mute`, `POST /participants/mute-all` | host | → `{muted: [pid]}`; a single mute that changes nothing answers `{muted: [], skipped?: "not_in_call" \| "mic_off"}`; 503 `call_disabled`; 502 `call_unavailable` (mute-all lists what was muted before the failure); 409 `cannot_target_host`, `not_active` |
| tracks, status | `active` (removed: only already declared tracks' data/finalize/state) | 403 `removed` otherwise; `not_admitted` for the lobby, `left` for someone who left |
| `POST /rejoin` | participant (status `left`) | a seat again, ignoring lobby and lock (they were admitted before); 409 `session_full`; 403 `removed`; 403 `not_admitted` for someone who left the lobby before being admitted (they come back through the invite link and the lobby as a new participant); rate limited with `join`. Implementation detail the table above did not have: without it a participant who left, or whose abandoned seat was released, had no way back |

Implementation notes (decisions taken while building the collector side):

- The host cannot `leave` (409 `host_cannot_leave`): the host ends the session. Admit/deny/remove on the wrong status: 409 `not_waiting`; unknown participant: 404 `participant_not_found`. Deny sets the status to `removed`.
- The roster is empty for anybody who is not `active` (a stranger in the lobby must not read who is talking); the host also gets the `waiting` entries. `settings`, `take` and `marker` events go to active participants only; `ended` goes to everybody; `you` only to its subject. A new event stream first receives `roster`, `settings`, `take` (current state), and `you` when the subscriber is not active.
- Heavy post-production kinds held during a take: `conform`, `transcribe`, `render`, `short-preview`, `thumbnail`, `thumbnail-previews`; `cut-preview` (audio-only) is light.
- Seats freed as abandoned are released lazily, only when a join, admission or rejoin needs the seat; `seatsUsed` in the view counts `active` participants as they are persisted.

## Test strategy

Policies are pure modules with table tests (take state machine, seats and abandonment, lobby/lock, rate limiter, call-token grants, upload policy, level policy, call-only decision, CPU hold). HTTP behaviour goes through the real app (`tests/unit/*` with `startServer`). Real media is exercised in Playwright against a **local `livekit-server` binary** (`LIVEKIT_E2E_BIN`, fetched by `scripts/fetch-livekit-server.sh` with checksum verification): call, host take start/stop with a late joiner, moderation and lobby, call-only guest, recording intact with the media server killed. The e2e job runs in CI (`.github/workflows/e2e.yml`). No test calls a paid API.

## Consequences

- `session.json` gains `settings`, `takes`, participant `status` and `leftAtMs`; older sessions load with defaults (`normalizeSession`).
- Seats are a runtime concept: `MAX_PARTICIPANTS` no longer bounds `participants.length`.
- The host is now a live moderator: a host who loses their browser still recovers through the claim link (unchanged), and a take can only be started by a host.
- Real-device behaviour (two captures of one microphone, hardware encoder load, hostile networks) is not provable in CI; the proof script and a manual checklist cover it and it is reported as unverified until run.

## Room client contract

What the view builds on (`src/web/lib/room.ts`; the view only reads fields and calls methods, `room.subscribe` fires after every change). `Room` takes a `RoomEnv` (`room-env.ts`) as its third constructor argument: the browser edges (devices, recorders, OPFS, WebAudio, event stream, LiveKit); `browserEnv()` is the real one and tests pass fakes.

**Modes.** `room.mode`: `recorded` (this device records), `callOnly` (the recording check failed but WebRTC exists and the server has a conversation: takes are ignored, the mic is the processed capture, `missingToStart` explains why Start is off, `recordingMissing` lists what is missing), `unsupported` (neither; `missingFeatures` is filled and only then). `support.ts`: `supportedForRecording()`, `supportedForCall()`, `supported()` (= recording), `decideCaptureMode()`.

**Session mirror.** `room.session = { loaded, settings, take, seatsUsed, maxParticipants, you: {participantId, host}, status }`, filled from `GET /` and kept current by the `settings`, `take`, `you` and `roster` events (`seatsUsed` = active entries of the roster). `room.isActive` = `status === "active"`. `waiting` gets only the lobby state and the event stream (no clock, devices, call or recording) until a `you: active` event; `removed` and `left` stop and release everything but keep uploading. `room.serverNowMs()` is the collector's clock (for "take running since" from `session.take.startedAtServerMs`).

**Phases.** `phase` is `setup` (the conversation and the devices popover; also between takes and after a participant's own Stop), `recording` (this participant's recorders run) or `finished` (the session ended only).

**Takes.** The host calls `startTake()` / `stopTake()`. On a `take` event `recording` a *ready* participant (`missingToStart` empty) starts recording by itself, exactly once per take number (duplicates and the replay after an event stream reconnect never start it twice, and never restart a take that was stopped by hand); a not-ready one gets `room.takeNotice = { takeNumber, sinceServerMs, missing: string[] }` (`missing: []` = only Start is left) and Start works as a late start (`start()` works at any time and never needs the screen picker). On `idle` every recorder of the take ends with `takeStopped`, `phase` returns to `setup`, the devices are re-opened and the call stays connected. `stopMine()` is the participant's own Stop (the view asks for confirmation first). Take decisions and starts run one at a time, so a stop can never overtake a start that is still opening devices. The pure rules are in `take-controller.ts`.

**Host actions** (all return a promise; a refusal becomes a notice): `startTake`, `stopTake`, `setLobby(bool)`, `setLocked(bool)`, `setAutoTake(bool)`, `admit(pid)`, `deny(pid)`, `removeParticipant(pid)`, `muteParticipant(pid)`, `muteAll()`, `endSession(force?)`. Participant: `leaveSession()` (only when `canLeave`: nothing records and nothing is uploading), `joinConversation()` (asks for the mic and camera itself if the pre-join screen has not, then joins the call; a guest who came through the pre-join screen, or who waited in the lobby, is joined by itself).

**Screen.** `screenStream` (null when not sharing), `shareScreen()` (needs the click; allowed while the call is connected or a recorder runs), `stopSharing()`, `screenControls` = `{ share, stop }`. The call publishes a clone; while this participant records, a screen recorder reads another clone (one segment per take and per share), so ending a take never ends a share. The browser's own "Stop sharing" ends the share and the segment.

**Studio.** `room.studioChoice` (the session's studio id or null), `room.mySeat` (0 to 4, from the roster), `room.studioState` (`{ fallback, running, stats }`: the level `full | recording-reduced | recording-off | call-off` or null, whether the cut-out runs, the worker's last frame statistics). Host: `setStudio(id | null)`. Everybody: `pickSeat(seat)` (a held seat gives the notice `studio.seatTaken`), `retryStudio()` (leaves `call-off`). The call's camera wish is the studio picture while the studio runs and the raw camera otherwise; the studio recorder is separate from `recorders`. The roster entry carries `seat` and `studioFallback` (client-reported through `POST /status`), and a step down raises a notice for the participant and for the host.

**Microphone and the call.** The recorded mic is raw. `micWarning` is `silent | quiet | clipping | null` (one per state change; `dismissMicWarning()` hides the current one until the state changes) from `level-policy.ts`. With headphones confirmed the call sends a clone of the raw recorded track; without, a separate processed capture of the same device (`call-capture.ts`); if the recorded track turned out processed, the extra capture is dropped, the call mic is muted and a notice says to use headphones. `room.call.micMuted` / `cameraMuted` follow the LiveKit publications, so a host mute shows (`call.micMutedByHost` tells it was not the participant's own).

**Uploads.** `room.uploadMode` is `full | trickle | paused` (`upload-policy.ts`): `trickle` (all recordings within one shared budget of 32 to 192 KiB/s that follows the call's uplink statistics, in 256 KiB requests, D10) while a take runs and the call is connected, `paused` on a poor or lost call connection or with `saveData`, `full` (1 MiB requests) at once when the take ends or the session ends. A `paused` upload keeps its place and consumes no retries; `uploader.statusOf(rec).phase` is then `paused`. Recording and upload progress reach the room's listeners at most once per `PROGRESS_NOTIFY_MS` (1 s).

**Deviations and limits.** The roster has a `callOnly` flag (`RosterEntry.callOnly`, reported by the participant in `StatusRequest.callOnly`), so the host's roster shows a call-only participant as `call only` instead of idle; it is client-reported presence, the collector does not verify it. The call-only mic is not level-monitored (it is processed, so the levels would say nothing about a recording).

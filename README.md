<p align="center">
  <img src="src/web/public/logo.svg" alt="SyncRecord logo" width="72" height="72" />
</p>

<h1 align="center">SyncRecord</h1>

<p align="center">
  Every voice at full quality, recorded locally. One clean track per person, collected by a small server you run yourself.
</p>

SyncRecord is for podcasts and interviews. The conversation happens on the same page as the recording: everybody opens
one invite link, talks first and records in takes. Each participant records their own microphone, camera and
optionally their screen **on their own computer**, so the quality never depends on the connection. The files are
uploaded in the background to a collector you host. After the session the collector remuxes every track and writes a
manifest with the start time of each track on one shared clock. The host then opens the session's project page to
transcribe, cut, lay out, caption and export the recording (see [Post-production](#post-production)).

There are no accounts, no payments and no cloud service: an invite link carries a signed token and storage is a local
directory or any S3-compatible bucket you choose.

## Features

- Recording needs a Chromium-based browser (Chrome, Edge, Brave) on Mac and Windows; up to 4 participants per session. A browser
  that cannot record (Safari, Firefox, a phone) can still join the conversation as "call only" when the conversation is on: it
  is not recorded.
- Separate tracks per participant and kind: microphone audio, camera video, optional screen share (started with the take or
  with "Share screen" at any moment of it, and stopped and started again as often as needed). Recorded with
  `MediaRecorder` in 1 s slices (video as H.264 in Matroska, or VP8 in WebM where the browser has no H.264 encoder; audio as Opus in WebM), each kind in its own recorder so one failure never
  takes down the others.
- Chunks are written to the browser's private storage (OPFS) first and uploaded in the background with resume. What the
  collector has confirmed leaves the browser storage at once, so the local store holds only what has not uploaded yet.
- Crash recovery: reopen the session link after a crash and SyncRecord finds the unfinished recordings and finishes their
  upload. SyncRecord never removes anything that has not uploaded.
- Shared clock: a handshake against the collector measures each browser's clock offset; the start time of every track
  and a short sync beep (plus a "clap now" prompt) are stored in the manifest.
- Browser storage check before and during recording (`navigator.storage.estimate`: the share of storage the browser gives
  this app, not the disk), with no hard session limit. While recording it counts minutes at the rate the recorders really
  write. A write the storage refuses (`QuotaExceededError`) stops nothing: the chunk waits in the tab's memory, uploads
  from there and is written once there is room.
- A guest joins with a link, a name and one click: a pre-join screen shows their camera and microphone level (before and
  during the lobby), then they are in the call and record by themselves. No consent boxes, no headphones question (an
  optional headphones toggle and a speaker-bleed test stay in the devices popover of the toolbar), and a live roster that shows who is
  recording what.
- English and Polish interface.
- Post-production on the collector, all local: transcript (faster-whisper, model chosen by available memory), cutting
  by transcript, silence removal, active-speaker and screen-share layouts (16:9, 9:16, 1:1), captions, loudness-normalised
  YouTube and audio exports, 20-90 s vertical clips and publish drafts (chapters, titles, thumbnails). Nothing is
  published anywhere by SyncRecord.
- Optional conversation in the page on LiveKit (join, mute, camera, leave, a grid of participants), **off by default**
  (`LIVEKIT_URL` and keys, see [Conversation](#conversation-optional)). Recording stays local and independent of it.
- Optional extras, both **off until configured**: a language-model provider (`LLM_URL`, or `LLM_PROVIDER=anthropic` with a key; the
  clips cut by the model, chapter titles, title drafts and a model-driven scene plan, see
  [Optional language model](#optional-language-model); the transcript text leaves the machine when it is on) and server-side
  telemetry to your own PostHog (`POSTHOG_KEY` and `POSTHOG_HOST`, see [Telemetry](#telemetry)).
- Host access across browsers: the host's project page can be opened elsewhere with a one-time claim link (see
  [Limits and honest notes](#limits-and-honest-notes)).
- Collector: small Node/TypeScript server, configured by environment variables only, runs with plain Node or Docker.

## Requirements

- Node.js 22 or newer.
- **ffmpeg** (with `ffprobe`) on the collector machine. This is a required dependency: after a session every track is
  remuxed with `ffmpeg -c copy`. The Docker image includes it.
- A Chromium-based browser (Chrome, Edge, Brave) for every participant who records. Camera and microphone access needs HTTPS, except on `localhost`. Other browsers can only join the conversation, without a recording (see [Conversation](#conversation-optional)).

## Quick start

```sh
npm ci
npm run build
cp .env.example .env        # set TOKEN_SIGNING_SECRET to at least 16 random characters
set -a; . ./.env; set +a    # or export the variables any other way
npm start
```

Open `http://localhost:8080`, enter your name and create a session, then send the invite link to the other
participants. They join the conversation on the same page; with the lobby on (the default) you let each person in. For
anything beyond your own machine put the collector behind an HTTPS reverse proxy.

### Docker

```sh
cp .env.example .env        # set TOKEN_SIGNING_SECRET
docker build -t sync-record .
docker run --env-file .env -e HOST=0.0.0.0 -p 8080:8080 -v syncrecord-data:/data sync-record
```

`docker-compose.example.yml` shows the same as a compose file: copy it to `docker-compose.yml`, create `.env` as above and
run `docker compose up --build`. The image listens on 8080, runs as the unprivileged `node` user and keeps recordings in
the `/data` volume (a bind mount must be writable by uid 1000). The Dockerfile builds with the classic builder as well as
BuildKit. The compose example sets no resource limits; add `mem_limit` (and `memswap_limit`) to the service if the host is shared.

For a clean server with public HTTPS and in-page calls, see the [redeploy runbook](docs/redeploy.md).

**Logs that survive a recreate.** The server writes one JSON line per post-production job start and end (`job_start`,
`job_end` with the wall time and the time of each stage), per API request that took a second or more to answer
(`slow_request`) and per 10 s window in which the event loop stalled for 200 ms or more (`event_loop_lag`). Docker's
default `json-file` log lives inside the container and is deleted with it, so `docker compose up --build` after an
upgrade loses the history of the run before. The compose example therefore sends the log to the host's journal
(`logging: driver: journald`, tagged `syncrecord`), where it outlives the container:

```sh
journalctl -t syncrecord --since "2 days ago"                       # everything, across recreates
journalctl -t syncrecord -o cat | grep '"event":"job_end"'          # the job timings
```

`docker compose logs` keeps working with the journald driver. On a host without systemd-journald use the `local` driver with
a size cap and save the log before a recreate (`docker compose logs --no-color > collector-$(date +%F).log`).

The image also carries the speech engine for **Transcribe**: `python3` and `faster-whisper` (CPU wheels only, in a
virtualenv on `PATH`). The model is **not** in the image (about 1.6 GB): it downloads into `MODELS_DIR` (`/models`, a
volume, so it survives container and image upgrades) on the first transcript job, which needs outbound access to
huggingface.co once and takes a few minutes. Mount the `/models` volume (the compose example does) so it is downloaded
only once. `ASR_MODEL` and `ASR_COMPUTE_TYPE` change the model and the compute type (see [Transcript and highlights](#transcript-and-highlights) for the automatic choice). To check an image:

```sh
npm run smoke:image -- sync-record   # transcribes a short Polish fixture inside the image; first run downloads the model
```

## Configuration

Everything is read from the environment (see `.env.example`). Nothing is hardcoded.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TOKEN_SIGNING_SECRET` | required | At least 16 characters. Signs invite and participant tokens. |
| `SESSION_CREATE_KEY` | empty | When set, creating a session requires this key. Use it on any public deployment. |
| `HOST`, `PORT` | `127.0.0.1`, `8080` | Listen address. |
| `TOKEN_TTL_HOURS` | `72` | Lifetime of one participant token (the host's and every guest's). A participant token is renewed every time the participant opens the session page, but never past `TOKEN_MAX_LIFETIME_HOURS`. The invite link has its own lifetime, `INVITE_TTL_HOURS`. |
| `TOKEN_MAX_LIFETIME_HOURS` | `336` | Absolute cap on a participant's sign-in (1 to 8760; default 14 days), counted from the first token they got. Renewal never goes past it; after it the person opens the session again through a new invite link, and the host through a one-time claim link (`npm run claim` on the server), which starts a new lifetime and ends every older host sign-in. The host's "Remove and end access" ends one guest's sign-ins at once. |
| `MAX_UPLOAD_BYTES` | `16777216` | Largest accepted upload request. |
| `STORAGE_DRIVER` | `local` | `local` or `s3`. |
| `STORAGE_LOCAL_DIR` | `./data` | Directory for the local driver. |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` | empty | S3-compatible storage; the bucket and both keys are required when `STORAGE_DRIVER=s3`. |
| `FFMPEG_PATH`, `FFPROBE_PATH` | `ffmpeg`, `ffprobe` | Where to find the tools. |
| `POST_DIR` | `<STORAGE_LOCAL_DIR>/post` (`./post` with S3) | Local directory for post-production: projects, proxies, analysis files and exports (always local, also with the S3 driver). |
| `POST_CONCURRENCY` | `1` | Post-production jobs that run at the same time. The video proxies of a preparation run in a lane of their own beside these (one at a time, at `POST_NICE` + 5), so the transcript never waits for them. |
| `POST_NICE` | `10` | Niceness of ffmpeg and speech-recognition child processes. |
| `POST_THREADS` | `0` | Threads per child process (ffmpeg, and each speech decoder); `0` lets the tool choose: `min(4, CPUs)` for ffmpeg, up to 4 per decoder for speech. CPUs are the ones the process may run on (a container's cpuset, `taskset`), or the container's quota when that is lower. |
| `POST_AUTO_PREPARE` | `on` | `on` or `off`. On: the server prepares a recording by itself. As soon as the session has ended and every track has arrived and been remuxed, it creates the project and runs the audio stage, then the transcript and (beside it) the video proxies; the page only shows the progress. A project the server could not prepare then (a restart in between) is made and prepared when its page asks for it, and a project whose audio is ready but whose transcript never started gets it the same way. A stage that failed, or a preparation the host canceled, is never restarted by itself. Off: the host presses **Prepare episode**. |
| `POST_TRANSCRIPT_LANG` | `auto` | The language of a transcript the server starts by itself: `auto` (detected from the first minutes of speech) or a language code such as `pl`. Set it when every conversation is in one language: a wrong guess costs a whole new transcript. The host still picks the language of a transcript started by hand. |
| `POST_MIN_FREE_GB` | `10` | A job is refused (HTTP 507) when the data directory has less free space than this. |
| `POST_RETENTION` | `keep-exports` | `keep-exports` deletes proxies and intermediates after an export; `keep-all` keeps them. They can always be deleted per session. |
| `LOUDNESS_LUFS`, `TRUE_PEAK_DBTP` | `-16`, `-1` | Default loudness target and true-peak ceiling of exports. |
| `MODELS_DIR` | `<POST_DIR>/models` (`/models` in the Docker image) | Where speech models are downloaded on first use. Models never go into git. |
| `ASR_PYTHON` | `python3` | A Python with `faster-whisper` installed (`pip install faster-whisper`; the Docker image has it); the transcript job runs it as a child process. |
| `ASR_MODEL` | unset (chosen by memory) | faster-whisper model. Unset: `deepdml/faster-whisper-large-v3-turbo-ct2` with 3 GiB or more, `small` from 2 GiB, `base` from 600 MiB, with a fall back to the next smaller one when the system kills the process for memory. Set it to pin a model; `small` is a faster, less accurate choice (about 2.5x as fast; 17% instead of 7% word error rate on Polish). |
| `ASR_WORKERS` | `0` | Speech decoders that run side by side in one transcript job (they share one copy of the model weights; the speakers' work alternates between them, so two speakers are decoded at once): `0` picks one decoder per 4 CPUs, rounded (at most 3: 6 CPUs give 2 decoders of 3 threads, 12 give 3 of 4), and fewer when the memory has no room for another decoder's extra (about 512 MiB for `large-v3-turbo`); `1` to `4` sets it. |
| `ASR_COMPUTE_TYPE` | `int8` | CTranslate2 compute type of the model on the CPU: `int8`, `int8_float32`, `int16`, `float32`, `auto`, ... (an unsupported one fails the transcript job). |
| `LLM_URL` | empty | Optional endpoint (base URL of an OpenAI-compatible server, or of an Anthropic API gateway) for the language-model features: clip cutting, chapter titles, title and description drafts, scene-plan suggestions. Empty = off (except `LLM_PROVIDER=anthropic` with a key, which uses `https://api.anthropic.com`), and every feature works without it. See [Optional language model](#optional-language-model). |
| `LLM_PROVIDER` | `openai-compatible` | `openai-compatible` (llama.cpp, Ollama, LiteLLM, OpenRouter, OpenAI, any server with `/v1/chat/completions`; key optional), `omp-gateway` (an OMP auth gateway; key and model required) or `anthropic` (the Anthropic Messages API; on only with a key). |
| `LLM_MODEL` | `default`; `claude-opus-5-5` for `anthropic` | Model name sent to the endpoint. Required for `omp-gateway` (`provider/model-id`). The Opus id is from Anthropic's release notes and not yet confirmed by a request; set this if it is wrong. |
| `LLM_API_KEY`, `LLM_API_KEY_FILE` | empty | Key for the endpoint (`Authorization: Bearer`; `x-api-key` for `anthropic`), from the environment or from a file (use the file with Docker/Kubernetes secrets); set at most one. Refused over plain `http://` unless the host is this machine, Docker's `host.docker.internal` or a Tailscale address. Never logged, never sent to the browser, never written to a job file. |
| `ANTHROPIC_API_KEY` | empty | The key of `LLM_PROVIDER=anthropic` when `LLM_API_KEY` and `LLM_API_KEY_FILE` are not set. Ignored by every other provider. Without a key the model stays off and no request is ever made. |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | empty | Optional in-page conversation on a LiveKit server you run (or LiveKit Cloud). All three or none; off when none is set. `LIVEKIT_URL` is the public `wss://` signalling URL without a path (`ws://` only for localhost); the secret must be at least 32 characters. See [Conversation](#conversation-optional). |
| `LIVEKIT_TOKEN_TTL_SECONDS` | `120` | Lifetime of a call token, 60 to 3600. A token is needed only to connect or reconnect (the page asks for a new one); a person the host removed can reuse a cached token for at most this long, and the collector keeps removing them from the room for that time. |
| `INVITE_TTL_HOURS` | `168` | Lifetime of the invite link the host shares (1 to 8760); the default is 7 days. The end is fixed when the link is made: the host's visits do not extend it. The host's invite card shows "Works until <date, time>". `POST /api/sessions/:id/invite/revoke` (host) ends the current link and answers with a new one. The invite card has a **Replace invite link** button for it (after a confirmation; links sent earlier stop working). Participant tokens use `TOKEN_TTL_HOURS`. |
| `INVITE_MAX_USES` | `24` | How many joins one invite link allows (1 to 1000); the default equals the session's lifetime cap on joins. A used-up link is refused (`invite_used_up`) until the host makes a new one. |
| `AUTO_TAKE_DEFAULT` | `on` | `on` or `off`. Whether a new session starts with auto take: the host's page starts the first take by itself when the second person has a seat. The host switches it per session (people panel); sessions saved before the setting existed keep it off. |
| `LOBBY_DEFAULT` | `on` | `on` or `off`. Whether a new session starts with a lobby, where a person who joins waits until the host admits them. The host switches it per session. |
| `RATE_LIMIT` | `on` | `on` or `off`. In-memory limits per collector process: 10 joins a minute per address and 30 per 10 minutes per session, 30 call tokens a minute per participant, 10 new sessions an hour per address. A refusal is `429 rate_limited` with `Retry-After`. |
| `TRUST_PROXY` | `off` | `on` or `off`. `on` takes the client address from the left-most `X-Forwarded-For` entry. Only behind a reverse proxy that replaces that header with the real client address (Caddy does by default; nginx needs `proxy_set_header X-Forwarded-For $remote_addr`); anywhere else the header is forgeable and the limits would be too. Off: the address of the TCP connection. |
| `POST_HOLD_DURING_TAKE` | `on` | `on` or `off`. While any session has a take running, queued heavy post-production jobs (`conform`, `transcribe`, `render`, short and thumbnail previews) stay queued with the stage `waiting for the take to end`; jobs that already run are not touched. They start when the last running take ends or its session ends. |
| `STUDIO_RENDER_COMMAND` | unset (the full edit is off) | The renderer of the full edit of a short, in the SyncHQStudio repository (Remotion, with a 3D end card): an argv split on spaces, to which the collector appends `check` or `run <job directory>`. Unset, the shorts step offers nothing and behaves exactly as before. **Production use waits for the Remotion licence decision and a deployment of the worker**; see `docs/shorts.md` "The full edit". |
| `STUDIO_RENDER_TIMEOUT_MIN` | `30` | A render that runs longer is stopped and the job fails with the reason `timeout`. 0.01 to 240. |
| `STUDIO_BRAND_NAME`, `STUDIO_BRAND_CALL_TO_ACTION`, `STUDIO_BRAND_ACCENT`, `STUDIO_BRAND_BACKGROUND` | `SyncRecord`, empty, `#F4B860`, `#0D0D10` | The end card of the full edit: the show name (at most 60 characters), the line under it (90), and two `#RRGGBB` colours. Used only when `STUDIO_RENDER_COMMAND` is set. |
| `POSTHOG_KEY`, `POSTHOG_HOST` | empty | Optional telemetry to a PostHog instance you operate. Off unless both are set; see [Telemetry](#telemetry). |
| `LLM_TIMEOUT_MS` | `60000` | Per-request timeout, 1000 to 600000. A timeout counts as a failure: the built-in rules answer instead. |
| `LLM_PRICE_INPUT_USD_PER_MTOK`, `LLM_PRICE_OUTPUT_USD_PER_MTOK` | the model's price (`claude-opus-5-5`: 5 and 25, an assumption) | What you pay per million input and output tokens, in USD; both or neither. Used only for the estimate the Shorts panel shows before a priced request. A model that is not on the code's price list and has no price set shows its tokens, not a sum (a model on this machine shows that it has no per-call price). |
| `SHORTS_TIMEOUT_MS` | `120000` | Timeout of the one request that cuts clips (the shorts agent), 1000 to 600000: its prompt holds a whole transcript and Opus may think first. A timeout falls back on the rule-based clips. |
| `WEB_DIR` | `./dist/web` | Built web client. `npm run build` writes a brotli (`.br`) and a gzip (`.gz`) copy next to every compressible file; the collector sends the one the browser takes (`Accept-Encoding`), hashed `/assets/*` as `immutable` for a year and the page itself as `no-cache`. The landing page loads no JavaScript of the project editor or the call: those are separate chunks, fetched when opened (the join form fetches the call's while the guest picks devices). The stylesheet is still one file for all pages. |

## Output

For a session with id `<id>` the storage holds:

```
session/<id>/manifest.json
session/<id>/<participant>/audio.webm
session/<id>/<participant>/camera.mkv
session/<id>/<participant>/screen.mkv
session/<id>/<participant>/studio.mkv      (only while the host has a studio on; studio-2.mkv, ... for further segments)
```

A video track is `.mkv` when it was recorded as H.264 (Matroska) and `.webm` when it was recorded as VP8 or VP9 (WebM); the
extension follows the mime the browser declared for the track, and the manifest `file` field names the actual file.

`<participant>` is `p1-<name>`, `p2-<name>` and so on (the host is `p1`). When someone records more than once (for
example after a crash) the later recordings are `audio-2.webm`, `camera-2.mkv` and so on, and the manifest lists every
segment with its own start time. Raw uploaded parts stay under `session/<id>/raw/` so a failed remux can be retried
(`POST /api/sessions/<id>/end` is repeatable).

`manifest.json` lists the participants (name, recording-basis version and time, browser) and for each track: the file, the
codec settings, the start time on the client clock and on the server clock, the clock offset with its uncertainty and
all samples taken during the recording, the sync markers, why the track ended (`stopped`, `trackEnded`, `trackMuted`, `stalled`, `sessionEnded`,
`crash`, `forced`) and the duration measured after remux. Server time is `clientTimeMs + offsetMs`; the client clock is
`performance.timeOrigin + performance.now()`.

When a microphone track ends or stays muted during a take, the client opens it again and records the rest as the next
numbered segment (see [ADR 0003](docs/adr/0003-microphone-recovery.md)). The gap between the segments keeps its length.
Each track also has `startedBy` (`take`, `manual`, `recovery`, `share`), `take` and `lastSampleClientMs` (the last data that
arrived, beside the wall end), and each participant `admittedAtServerMs` and a `capture` list: permission result, start
decision of the take, microphone mute, end, stall and device changes, and each attempt to open the microphone again with its
result (no audio, no personal data).

Drift between microphones and variable frame rate are **not** corrected in the collector. The manifest carries what
the post-production step needs to do that.

## Post-production

The server prepares a recording by itself (with `POST_AUTO_PREPARE`, the default): as soon as the session has ended and
every track has arrived and been remuxed, it creates a project under `POST_DIR` and runs the preparation, whether or not
anybody has the page open. The host opens `/project/<session id>` from the results card and watches it. The preparation
is three jobs ([ADR 0005](docs/adr/0005-server-side-preparation.md)):

1. **conform**, the audio stage: every microphone becomes a 48 kHz mono FLAC of the recording only, with the clock drift
   (measured from the handshake samples against the media duration; applied only for recordings of at least five
   minutes) removed; its `startMs` says where it starts on the timeline (no padding: a consumer delays it itself).
   Waveform peaks and a level track over the whole timeline are written next to it, and the preview mix for the player.
2. **transcribe**, queued by the server the moment the audio stage ends (it needs nothing else).
3. **proxies**, beside the transcript in a lane of its own at a lower priority: every camera, screen and studio
   recording becomes a 480p constant-frame-rate H.264 proxy (24 fps, 15 for a shared screen; x264 `veryfast`, `fastdecode`),
   again of the recording only, with its `startMs`. The editor and the player work before the proxies are there.

The original recordings are never modified. A project prepared by an older version keeps its padded files (no
`startMs`): every consumer reads them as the whole timeline, so nothing is migrated.

Jobs run in a small persistent queue (`POST_DIR/<id>/jobs/*.json`). A job survives a collector restart: it is resumed
(up to three attempts) or marked failed with a reason, and a leftover ffmpeg from the killed process is removed. Jobs
refuse to start below `POST_MIN_FREE_GB` of free disk. Proxies and intermediates can be deleted per session from the
project page.

### The project page

The page is a workspace in five steps. The transcript is a column of its own beside every step, sticky and scrolling by
itself (so playback follows the current word inside the column and never moves the page); under 1000 px of width it sits
under the step.

1. **Prepare**: the progress of the preparation the server runs by itself (the sound, the transcript, the picture). With
   `POST_AUTO_PREPARE=off`, or to retry a stage that failed, one button (and the language of the conversation) runs it.
   The episode can be played as soon as the sound is ready.
2. **Episode**: the picture that cuts to whoever is speaking, **Play the preview**, **Export video** (or audio) and the list
   of exports. The scenes and layout and the settings of the export are in folded sections.
3. **Shorts**: when the transcript is written, rules propose two or three shorts by themselves (no language model, no cost, nothing to click); the step opens with the cards. A live 9:16 preview to watch, **Keep**, then rendering with captions (one short, or **Render approved** for all of them); a finished short plays from its file and is downloaded with **Download MP4**. **Propose again** looks for more by the rules; a separate, priced request can ask the language model for other proposals, including compilations. Without a transcript the step offers to create it. See [docs/shorts.md](docs/shorts.md).
4. **Cover and text**: chapters, a title and description draft, and thumbnails.
5. **Details**: the tracks with their offsets and clock differences, the working files (prepare again, delete) and the
   one-time link for another browser.

Each tab shows whether its step is done, in progress or still to do. The step that was open last is remembered per browser tab.

### Transcript and highlights

**Transcribe** runs a local speech-to-text job (no cloud). Each track is searched for speech first (energy on the level
track, and a track counts as speaking only when it is not just another speaker's voice leaking into its microphone), so
silent stretches and bleed never reach the engine and a silent track produces no text. The engine is
[faster-whisper](https://github.com/SYSTRAN/faster-whisper) in int8 on the CPU; it needs a Python
with `faster-whisper` installed (`ASR_PYTHON`; the Docker image has it) and downloads the model into `MODELS_DIR` on first use, never into the
repository. Without `ASR_MODEL` the server picks the largest model that fits its memory (the lower of the container's
cgroup limit and the machine's memory): `large-v3-turbo` from 3 GiB, `small` from 2 GiB, `base` from 600 MiB. If the system
still kills the speech process for lack of memory, the server drops to the next smaller model and remembers that until it
restarts; when even `base` does not fit, the job fails with a "Not enough memory" message that names the limit. A model
pinned with `ASR_MODEL` is never replaced. `base` is fast and small but noticeably less accurate, especially in Polish. Words carry their own start and end on the project timeline; words heard on two tracks at once are reduced to
the louder one. The speech model is loaded once per job into a Python worker that stays up until the job ends (JSON lines on stdin and stdout), the speech
is cut into small batches that its decoders take in turn, and the language of a project set to automatic is detected once. While the job runs the
Episode step already shows the words found so far, with a progress bar per speaker (read-only: cutting by words starts when the transcript is
finished). The editor itself needs only the recordings, so it opens as soon as they are ready and the transcript fills in beside it. The language is detected per project or set by hand. The transcript is searchable, click-to-seek, and
exports as SRT, VTT or plain text (with or without speaker names). Pressing **M** (or the button) while recording drops
a highlight marker into every active recording; the markers show up as chips above the transcript.

While the episode plays the transcript column follows the current word and keeps it in the upper third. Scrolling the column
yourself (wheel, touch, keys or its scroll bar) stops the following and shows **Follow playback**; the button, a seek on
the timeline or pressing play after a pause of two seconds or more resumes it. Clicking a word never moves the text under
the pointer. A clip's **Preview in 9:16** plays that stretch on the player in the vertical frame (the saved layout is not
changed) and stops at its end; the layout preview warms up the pictures of the scenes that start within the next two
seconds, so a cut lands on a frame that is ready.

Measured on this build's 10-minute test conversations (read speech, two speakers, 12 vCPU, no GPU): word error rate 5.0 %
English and 7.0 % Polish; about 0.15-0.4x real time; 1.7 GB of memory. Word starts land within 100 ms of the reference
for roughly 70 % (English) and 85 % (Polish) of the words, so cuts through words stay at the pause middle, never at a
word edge.

### Cutting

The transcript on the project page is also the cutting tool. Click a word to play from it, shift-click or drag to select
a stretch of words, then **Delete** (the key or the button), **Keep only** or **Restore**. Cuts go through the middle of
the pauses around the words, removed words are struck through, and the player skips every removed part. **Silences**
finds the pauses in which nobody speaks (minimum length and the gap to keep are adjustable), lists them for review with a
per-silence preview (1.5 s before, the jump, 1.5 s after) and applies the checked ones as one undoable step. The strip
above the transcript shows the combined waveform, the removed ranges, the highlights and the selection, and seeks on
click or drag. Undo and redo are `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z` and `Ctrl+Y`. The edit is saved a moment after every
change as `POST_DIR/<id>/edl.json` (a save made from a stale copy is refused and the saved edit is loaded instead);
nothing in the recordings changes. **Render preview** writes the audio with the cuts applied (`proxies/mix-cut.m4a`) so
you can hear the real joins. Preparing the recordings for the first time also cuts the wait before the second participant
arrived (everything up to 3 s before that person's first track, when it is at least 10 s) as the first revision of the list;
a banner on the timeline says so and puts it back in one step, and a list that already has a revision is never overwritten.
Cuts can also be made on the timeline itself, with or without a transcript (`docs/episode-timeline.md`).

### Export

**Export** renders the edit to a file: YouTube 1080p30, 1080p60, 4K 30 and 4K 60 (H.264 High, 4:2:0, 2 B-frames, closed
GOP of half a second, AAC 48 kHz stereo, `moov` first, no edit list) and audio-only MP3 or WAV. Audio is taken from the
conformed tracks and normalised in two passes to `LOUDNESS_LUFS` (default -16) with a true peak limit of
`TRUE_PEAK_DBTP` (default -1); video is taken from the original recording, conformed at full size, and cut at the same
frames. Progress is shown, a running export can be cancelled (the ffmpeg process is stopped), and finished exports are
listed with download and delete. With `POST_RETENTION=keep-exports` (default) the proxies are deleted after an export;
use **Prepare the recordings** on the Episode step to edit further. `POST_THREADS` bounds the encoder threads.

On the Episode step the **Export settings** fold lists the formats (video and audio groups) and shows the server's loudness
target and true-peak limit under *Advanced*, where one camera can also be chosen instead of the layout's scenes. A bar
shows the stage (loudness measurement, then encode) and **Cancel** stops the render. Finished exports are listed with
size, length, measured loudness and a download link. After an export with the default retention the page says that the
preview media were removed: the transcript, the cuts, the layout and the list of exports stay, the cuts can still be
edited and undone, and **Prepare the recordings** brings playback back without losing the undo history.

### Layouts and vertical video

When a project has picture sources, the export is composed by one layout engine (`src/shared/layout.ts`) whose geometry
the browser preview and the ffmpeg render both use. Layouts: solo, side by side, grid, speaker with thumbnails, and
screen with camera. The canvas is 16:9, 9:16 (Shorts, Reels) or 1:1, filled or fitted, over a colour or a blurred copy of
the picture. On 9:16 every picture stays inside the safe area, clear of the platform's title and buttons. **Active
speaker** switching follows who is talking on their own microphone (a voice that only leaks into someone else's
microphone does not count), with a minimum time on screen, hysteresis, a short hold after speech ends, and a rhythm
(calm, balanced, lively). Manual scene edits are layered over the automatic ones, are saved separately (`scenes.json`) and
can be undone or cleared. A participant who recorded a microphone and no camera (a phone call, a guest with the camera
off) is a speaker like any other: their voice drives the switching and the scene list offers them as a source. Their
picture is a **name card** (a round avatar with the initials, the name under it) that the preview draws and the render
generates at the size of its tile, so it needs no video; their microphone is mixed into the program like every track.

On the Episode step the **Change the picture** fold (the layout controls) drives the live preview in the player at the top of the page. It draws the layout engine's own
geometry (the same percentages the render derives its crops from) with the 480p proxies and keeps every picture in step
with the audio, frame exact while paused. Buttons pick the layout and the shape; how pictures fill their tile (automatic,
fill or whole picture), the background (a colour, or a blurred copy of the featured picture with a strength slider), the
rhythm, the shortest scene, what to show while nobody speaks and "Do not feature the screen" (cameras only, for projects with
a screen track; it is saved in the plan and can be undone) are saved like the cuts. The scene list shows each scene
with its layout and featured picture, marks the scenes changed by hand and resets them one at a time; the strip under the
player marks the scene boundaries. The layout has its own undo and redo (`Ctrl/Cmd+Z` while the focus is inside the
layout controls; elsewhere the same keys undo cuts). When the proxies have been removed the preview says so and the layout
stays editable. `/project/<id>?hooks=1` exposes `window.__syncPreview.seekMs(ms)` for `scripts/bench-preview-ssim.ts`,
which compares preview frames with the exported video (SSIM, gate 0.98 per frame).

The Episode step also has a **Timeline** (`docs/episode-timeline.md`): one lane of the picture the episode shows and one of whose voice
carries it, then per participant a sound lane (waveform), a camera lane and a screen lane. A click on the lanes, the scrubber under the
toolbar or a click in the transcript moves the player; the view zooms (buttons or `Ctrl/Cmd` + wheel) and follows playback. Dragging
over the lanes selects a stretch, and a click on the picture lane selects a scene; for the selection you pick the main picture and the
layout, or put it back to automatic. These are the same overrides, history and save as the scene table above, so the table, the
timeline, the preview and the export always agree. The microphones are always in the mix; the timeline only decides the picture.
The same selection is cut out of the episode with `Delete` (or marked with `I` and `O` at the playhead), a cut stretch is restored with
`Enter` or reshaped by its edges, and a right click opens the actions for what is under the pointer (`Ctrl+B` splits a scene at the playhead).
A microphone recorded much quieter than the others (more than 10 dB under the loudest) is lifted by a static boost, up to 48 dB, before voice
activity, scenes, silences, the transcript, the preview mix and the export compare or mix it; run **Prepare again** on an older project to rebuild its mix.

### Captions

Exports can burn in captions (five presets, bundled Noto Sans, Polish diacritics included, word highlighting on three of
them) laid out inside the safe area, and write matching `.srt` and `.vtt` files next to the video. Captions follow the
cuts: removed words are dropped and times are moved onto the edited timeline. Rendering uses libass through ffmpeg; see
`docs/captions.md`.

### Audio cleanup

Three optional steps run inside the export's one ffmpeg graph, on microphone tracks only. All are **off by default**:

- **Level speakers**: one static gain per track (at most ±12 dB) so every voice sits at the same speech level.
- **Bleed gate**: while another track is the clear speaker and this one is not, this track is attenuated (default -30 dB, ramps of 10 ms in and 80 ms out, 40 ms look-ahead so onsets stay intact). On the synthetic bleed fixtures it lowered bleed by at least 24 dB with no clipped onsets, but overlapping speech loses some frames and it has not been judged by ear, so use it for close-microphone sessions and listen first.
- **Denoise**: RNNoise through `arnndn`. The model is not in the repository: `POST /api/sessions/<id>/project/audio/denoise-model` (the Denoise button in Export) downloads it once into `MODELS_DIR/rnnoise`, the only network call besides the speech model.

Loudness is normalised after the cleanup, so the export still lands on the target. Details and measurements: [docs/audio-cleanup.md](docs/audio-cleanup.md).

### Clips and publishing

**Clips** proposes 20-90 second stretches that start and end on sentence boundaries, from a question and its answer, speech
energy and pace, and the moments marked with M; each suggestion says why it was chosen. A clip is a child project with its
own range and preset (vertical 1080x1920 by default); its start and end can be adjusted word by word and it is exported
with the same renderer, captions included. **Publish** drafts chapters (checked against YouTube's rules: the first at
00:00, at least three, ascending, at least ten seconds apart), three title variants and a description from the transcript,
and makes thumbnails (3840x2160, or 2160x3840 for a Short, under 50 MB; see [Thumbnails](#thumbnails)). All of it works
without a language model; the optional one is described under [Optional language model](#optional-language-model).

On the project page the **Shorts** panel lists the proposals (made by the rules when the transcript is written and kept on the server, so they are there when the step opens and after a refresh; a discarded one stays discarded, also after an edit; they are made again when the transcript or the episode edit changed) with their reasons, hook and text excerpts; every proposal and every approved short can be
played as **Preview in 9:16**: the excerpts play in order in the browser inside the vertical frame, with the captions (the same layout the
render burns in), the hook card and the effects chosen for the short (pop captions, push-in, progress bar, the transition at a join, the end card) over the picture, and nothing is rendered on the server; the Effects fold says in one line that the preview approximates the render, and `docs/shorts.md` "Preview and render" lists the differences. Any proposal can also get a **rough cut** (a small
vertical file made by ffmpeg that plays the excerpts in the short's order, without captions; it is the fallback for a file you can send), every excerpt's start and end move one word at a time, **Approve** saves the short (excerpts, title, hook), and
the hook text, the effect choices and the caption preset are stored with it on the server (so a reload or another browser shows them, and the preview and the render use them; the hook text is yours to change or empty, at most 70 characters so that its card fits the 9:16 safe area; see `docs/shorts.md` "Stored with a short"). The list a priced request to the model made is kept beside the rules' proposals, also after a reload, an edit of the episode and **Propose again**; when the episode was edited after the list was made the step says so and marks the proposals that now cross a cut, without asking the model again, and only your next priced request replaces it (the page says so before the click). The approved short is rendered (vertical 1080x1920 with captions by default; a compilation plays its excerpts in its own order; its **Effects** fold offers a hook card over the first two seconds (on by default), a crossfade or a slide at the joins of a compilation, a slow push-in, a progress bar and a 1.5 s end card, all made by ffmpeg in the same render (a transition and the push-in act between excerpts only; a cut of the episode inside one excerpt stays a plain cut), see `docs/shorts.md` "Effects") and
the file is in the exports list. Where the server names a renderer (`STUDIO_RENDER_COMMAND`, off by default), an approved short of a project with a picture also offers a
**Full edit (3D card)**: the same short made with Remotion (animated captions, hook card, transitions, push-in, progress bar, an end card with a 3D card), a few minutes of work in the
same queue, with its progress, its result among the exports and a reason when it fails; the simple render is not touched (`docs/shorts.md`, "The full edit"). The **Export** panel gains burned-in captions in five styles (with captions on, .srt and
.vtt files are also written next to a video) and audio cleanup (level the speakers, reduce bleed between microphones, reduce
background noise); every option is off by default, and the noise model is downloaded only when you ask for it. The
**Publish** panel shows the chapters with YouTube's rules checked and a copy button, the title and description draft, and the
thumbnails (a strip of ranked frames, a headline with ideas, then a picture you can download). Everything
in them is made by built-in rules. The language model, where one is configured (`LLM_URL`, or `LLM_PROVIDER=anthropic` with a key), is reached only from
a button that names it, one per use: "Title the chapters with the language model", "Write the title and description with the language model",
"Ask the language model for headline ideas" (Publish) and "Choose the layouts with the language model" (the scene plan of the layout editor), plus the Shorts panel's
own button. Every such button shows the estimated price of the request under it before the click, is off until pressed, says what it sends (under "Details", closed by default), and one click is one request; without a configured model it is disabled and says why.
What the model answered is kept with the project and is still there after a reload (see [What the model made is kept](#what-the-model-made-is-kept)).

### Thumbnails

Everything is made on the server from the recording with ffmpeg; no picture is sent to a model or anywhere else. The Cover
and text step goes through three things:

1. **Frames.** A job (`thumbnail-previews`) renders up to twelve 640x360 JPEG candidates (360x640 for a Short) from the
   moments the transcript and the loudness point to (markers, starts of the best clips, the loudest stretches, the middles
   of the sentences that say the most), each in the middle of a spoken word and showing the camera of whoever speaks. They are
   scored by what ffmpeg can measure, without face detection: brightness near mid grey, contrast (10th to 90th percentile of
   luma), colour (saturation) and sharpness (share of edge pixels, judged against the other candidates). Dark, over-bright,
   flat and blurry frames are labelled and come last; at least three are always offered. Open eyes and the expression are
   what ffmpeg cannot see, so the page says so, and **Show frames just before and after this one** renders the frames 0.4 and
   0.8 s either side of the picked one (a blink is over by then). The pictures live in `thumbs/<jobId>/` of the project; the
   newest 24 jobs are kept.
2. **Headline.** At most five words. The ideas come from the words spoken at the frame: the first complete clause of the
   sentence, keyword headlines (English and Polish), generic ones for a recording without speech; none repeats the title. Opening the step, picking a frame
   and a reload show the built-in ideas and make no model request. With a language model configured, the button "Ask the language model for
   headline ideas" makes one text-only request (the sentences around the frame and the title) for the picked frame and returns
   three hooks; they are checked (five words, no title repeat, no duplicates) and the built-in ones fill the gaps. The letters
   are white or yellow. The headline takes the third opposite the speaker, left or right as you choose, and the top of a Short; the page
   shows it on the chosen frame the way the server will place it.
3. **Picture.** `POST /api/sessions/<id>/project/jobs` with `{"kind":"thumbnail","params":{"atMs":…,"kind":"video","text":"…","color":"white","side":"left"}}`
   renders 3840x2160 (2160x3840 for a Short) from the original recording: the speaker's camera alone, enlarged 1.25 times with the face
   placed opposite the text (a Short is not enlarged, but its camera fills the whole 9:16 picture, cropped around the face: no bars, no safe-area inset), a little contrast, saturation and sharpening, a soft vignette, then the
   headline in bold Noto Sans with an outline, at the largest size that fits its third of the picture. A dark translucent plate
   goes behind the text only when the picture under it is bright (mean luma above 110).

Routes of this step: `POST .../project/thumbnail/previews` (`{kind, around?}`, queues the frames job and answers 202 with it) and
`POST .../project/thumbnail/hooks` (`{atMs, title?, llm?}`, answers `{hooks, sentence, title, llmUsed, keptShown, llmAvailable, llmAsked, llmFailure, model}`; the model only with `llm: true`) and its read `GET .../project/thumbnail/hooks?atMs=&title=` (the kept ideas of that frame when the model's result is selected, else the built-in ones; never the model);
the former `GET .../project/thumbnails` is gone.

### What the model made is kept

A paid answer is not thrown away. The successful answer of each of the four places that can ask the model (chapter titles, the title and description
draft, the headline ideas of a thumbnail frame, the scene plan) is written to `model-results.json` in the project directory, and the page shows it again
after a reload, in another browser and after "Refresh", saying in words that the language model made it and when. Nothing but a successful answer to a click
writes the file: a project nobody asked the model about has none, and a failed request, a read, a reload, a switch or an estimate leave it as it is.

- **Way back and again.** Each place has "Show the rules' result" and "Show the language model's result": one `POST .../project/model-results/<place>/use`
  (`{use: "rules" | "model", atMs?}`), no request to the model. The choice is kept too, so another browser sees the same. "Throw the language model's result away"
  (`POST .../model-results/<place>/discard`) is a button of its own with a question before it; nothing else deletes a kept answer.
- **Replacing.** A new click replaces the kept result of that place only when the model answers usably, and the control says so before the click ("A new request replaces the result from …, only if it succeeds"). A failed request leaves the kept result and the page says it stays.
- **Headline ideas belong to the frame they were asked for**; the last 12 frames asked keep their ideas, the one asked for longest ago goes first (`HOOKS_KEPT_MAX`, `src/shared/model-results.ts`).
- **When the episode changed.** Each kept answer carries the hash of the transcript and the revision of the episode edit it was made from. When either differs, the place says so and does
  not ask the model again, and says what still fits: chapter titles stay on the chapters that start at the same time (the others get the rules' title, the list stays valid for YouTube);
  the scene plan counts the stretches the model saw that are still stretches of the plan; headline ideas say whether the words spoken at the frame are still the same.
  The kept scene layouts are never put on the plan again by themselves: "Apply the model's layouts to the plan again" is one undoable step.
- **The draft after an edit: the chapter block follows the cut.** The description of a kept draft carries the chapter list of the cut it was written for. When the episode is edited, that
  block, and only that block, is rebuilt for the chapters in effect now (the chapters step's list: kept model titles where they still fit, the rules' titles elsewhere), so Copy never hands out
  old chapter times; the summary, the titles and the tags stay as the model wrote them. The rebuild is **computed on every read** (`refreshChapterBlock` in `src/shared/publish.ts`, `GET`/`POST .../publish/draft`,
  field `chapterBlock`); `model-results.json` keeps exactly what the model wrote, and reading or copying costs no request. A draft that is on the page without being kept (the rules' draft) follows the cut
  the same way after the page reads the chapters again (on opening the step, "Refresh", a reload). The block cannot be rebuilt safely, and **Copy of the description is blocked** with the reason in words
  and an offer of a new draft (the rules' draft, free; the model's, with its estimate), when the block is not in the description as it was written (changed by hand, or the file's chapter list cannot be read back),
  or when the description with the new block would be longer than 5000 characters. The text of a blocked description is not shown; the titles and the tags stay.
- **What is under each button.** Two short lines are always in view: the estimate and, when a result is kept, that a new request replaces it (only if it succeeds). A kept result adds one line (it is the language model's, and when) and,
  after an edit, one line that says so and what it means for this result; the buttons to show the rules' result, the model's result and to throw it away stay visible. Everything else is behind one closed "Details" disclosure per button
  (a native `details` element: reachable by keyboard, its state exposed to assistive technology): what is sent and where it goes, that one click is one request, how the estimate is made, what a failed request leaves, the bound of kept
  headline answers, that a kept result is kept with the project, and the counts of what still fits. With no model configured the button is off and its one-line reason is in view.
- **The chain.** With the model's chapter titles kept (and selected), the description draft, the rules' and the model's alike, is written with them, without a second request for titles; otherwise with the rules' titles.
- **The estimate** under each button is computed by the server for the request as it would be sent now (`src/server/post/model-offer.ts`: the prompt each place builds, its answer budget, `LLM_PRICE_*` or the same table
  as the shorts estimate; a model on this server or network has no per-call price; an unknown price shows the token count only). It is in the `model` field of the read of each place
  (`GET .../chapters`, `GET .../publish/draft`, `GET .../thumbnail/hooks?atMs=`, `GET .../scenes/suggest`). Computing it never calls the model; until it is known the button stays off.

### Optional language model

Off unless a model is configured: `LLM_URL` is set, or `LLM_PROVIDER=anthropic` with a key. It is then used only when a
request says so with `llm: true` in the body of a POST, and the page sends that only from a button that names the language model
(one click is one request, nothing is ticked by default). A GET never calls the model; a POST without the field, with `false` or with
anything else gets the built-in rules. Five things use it, each with a built-in fallback: **assembling the shorts** (the shorts agent,
below), the **chapter titles** (`POST /chapters`; start times and count never change; `GET /chapters` shows the kept titles when selected, else the rules'), the **title and description draft**
(`POST /publish/draft`, one request), the three **headline ideas** of a thumbnail (`POST /thumbnail/hooks`), and a **scene-plan suggestion**
(`POST /scenes/suggest`, layout per stretch of the recording). Opening a project, a step, the frame job, picking frames and a reload never call it
(tests with a counting stand-in for the model server pin this: `tests/unit/post-model-on-click.test.ts`, `tests/e2e/model-on-click.spec.ts`). Any failure (refused, timeout, overload, an answer that
does not validate) returns the built-in result and a short reason; nothing is retried.

What the model receives: transcript text and timings (for the thumbnail headlines only the sentences around the chosen frame and the title) and, for the scene plan, a few numbers per stretch (speech, overlap and
silence share, loudness, speaker changes, screen share yes/no). Never audio, video or frames. **The transcript text leaves
this machine whenever the provider is not on it** (`anthropic`, or an `LLM_URL` that is not loopback or the Docker host); the
buttons say so. Point it only at a service you may send it to.

The model chooses from a fixed list per stretch (never timestamps) and its layouts are written as ordinary scene overrides
in one undoable step, so the plan stays hand-editable. Highlights and cut suggestions are only listed, never applied.
Transition types are not part of the editor (the renderer makes hard cuts), so none are suggested. Without a model the
same button gives no layout changes and lists long silences as cut candidates and the clip suggestions as highlights.

#### The shorts agent (shorts assembled by the model)

The built-in rules (`suggestClips`, single moments only) make the two or three proposals the step opens with, as the last step of
the transcript job; they never call a model. With a model configured, the **Shorts** panel's separate control "Ask the model for
other proposals" asks it for the shorts instead: it shows the estimated cost of that run (from the transcript length and the model's
price, labelled as an estimate) and whether the transcript text leaves the server, before the click. Where no model is configured the
control is disabled and says why. One click is one request; opening the step, a refresh, **Propose again** and the transcript job
never call the model (see "Cost and consent" in [docs/shorts.md](docs/shorts.md)). The run happens on the server (`POST /clips/suggest` starts it and answers at once, `GET /clips/suggest` reads it): the page shows progress, survives a refresh and finds the stored proposals again without asking the model; a click while a run is active gets that run back, never a second request. A failed run shows its reason (no transcript, a restart of the server, a server error, and for the model its failure class such as a refused key or a timeout) and a retry button; the server logs the outcome and the failure class, never transcript text. The model reads the transcript and proposes 2 to 4 shorts
(`count`, at most 4). A short is a list of 1 to 6 **segments** that play one after another in the order given: one concrete moment, or a
compilation of excerpts from the whole episode (a hook from late in the recording first, then the story). Each short has a title, a
hook (the opening line), a reason, a score and its segments (`startMs`, `endMs`). The code never trusts the answer: every segment is
snapped to sentence boundaries, segments that follow each other in the recording within 1.5 s are joined into one excerpt, any other
overlap makes the short invalid, the segments added up must be 20-90 seconds (the last segment is shortened or grown by whole sentences; a
single moment may be padded with silence up to but never over the neighbouring words; the length is measured after the episode edit's cuts),
a segment of a compilation is at least 3 seconds, and a short that cannot be made valid is refused as a
whole (a wrong segment is never patched) when, for example, a segment lies outside the recording, it has no title, fewer than 6 words or 5 seconds of speech, or
a silence of 10 seconds. Shorts that share more than 20 % of their material or a title are dropped; the best by score stay. The cards say
**Assembled by the model** or **Cut by rule**. Stretches the episode edit removed are not shown to the model.

If the model fails, answers with something that is not JSON, or none of its shorts is valid, the rules cut the clips as
before; the page says so and the response carries `source: "rule"` and the reason in `llmFailure` (`http_401`, `timeout`,
`not_json`, `bad_shape`, `no_valid_shorts`, ...). Without a model or a key, no request is made and the rule path runs unchanged.
The full contract, the rough cut and the hand-off to the captions stage are in [docs/shorts.md](docs/shorts.md).

What the model receives for the shorts: the transcript **text** and its timings only, one line per sentence
(`startMs-endMs S1: text`, speakers anonymised as S1, S2, never names), the moments flagged while recording (`M @ ms`), the
length of the recording and the limits. Never audio, video or frames. **With the `anthropic` provider (or any URL that is not on this
machine) the transcript text leaves this machine for that service.** Token budget: the transcript part of the prompt is at most
120 000 characters (about 40 000 tokens, a little over three hours of speech); a longer recording is shortened
deterministically in this order, stopping at the first step that fits: reactions ("yeah") left out, sentences cut to 200
characters, to 80, then every k-th sentence kept (sentences near a flagged moment always). The times of the lines that
remain are never changed. `SHORTS_TIMEOUT_MS` (default 120000) bounds the one call, because Opus may think before it answers.

Providers share one small interface (`LlmClient` in `src/server/post/llm.ts`: `enabled` and `rank(prompt)` returning
parsed JSON or `null`). To add one, implement it and register it in `PROVIDERS`; for a service that speaks the OpenAI
chat-completions protocol you only need `LLM_URL`, `LLM_MODEL` and your own `LLM_API_KEY`:

```sh
LLM_URL=https://api.openai.com
LLM_MODEL=<model id of your choice>
LLM_API_KEY_FILE=/run/secrets/llm_key
```

`anthropic` talks to the Anthropic Messages API (`POST /v1/messages`, headers `x-api-key` and `anthropic-version`). It
needs no `LLM_URL` (the default is `https://api.anthropic.com`; set it to point at a gateway or proxy) but it does need a
key, and it is never on by itself: it is on only with `LLM_PROVIDER=anthropic` **and** a key in `ANTHROPIC_API_KEY` (or
`LLM_API_KEY` / `LLM_API_KEY_FILE`, which win). `LLM_MODEL` defaults to `claude-opus-5-5` (Opus 5.5, id taken from
Anthropic's release notes of 2026-09-22 and not yet confirmed by a real request: set `LLM_MODEL` if it is wrong). No
`temperature` is sent (current Opus models refuse sampling parameters) and the answer is read from the `text` blocks
(a thinking block is skipped). Never put the key in the repository, in a job file or in the browser: it is read from the
environment once and sent only as `x-api-key` to the configured URL; a redirect is refused.

```sh
LLM_PROVIDER=anthropic
LLM_API_KEY_FILE=/run/secrets/anthropic_key   # or ANTHROPIC_API_KEY=... in the service's environment
# optional: LLM_MODEL=claude-opus-5-5  SHORTS_TIMEOUT_MS=120000  LLM_URL=https://your-gateway.example
```

`omp-gateway` talks to an OMP `auth-gateway` (`omp auth-gateway serve`) that holds provider credentials for
you (`LLM_MODEL=provider/model-id`, a per-client token from the gateway's `--clients` file as the key). Give the
application a gateway client token, never the token of the auth broker behind it: a broker token exposes every
credential the broker holds. Using a chat subscription this way is the operator's own responsibility: Anthropic's
terms do not allow routing subscription credentials through third-party applications, and OpenAI limits subscription use
to its participating apps. It is meant for a private, single-operator installation; anyone else should use their own API
keys with `openai-compatible`.

## Conversation (optional)

Off by default. When `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` are set, the session page opens with the
**stage**: the conversation fills the window, with a toolbar at the bottom. Joining needs one click and no recording setup.
The toolbar has icon buttons for the microphone and the camera (each with a menu to pick the device; Ctrl/Cmd+D and Ctrl/Cmd+E
toggle them), screen sharing (shared with everyone, recorded only during takes; the button is hidden when the browser has no
screen capture, as on phones), the layout menu, a "more" menu (with **End session** for the host), leave, and buttons that open
a drawer on the right: **People** (the invite link, the roster, the lobby and lock for the host), **Recording** (the take, the
track list, the local copies). A **Devices** button opens a popover with the microphone and camera choice, the level meter, the optional
headphones toggle, the speaker-bleed test and the browser storage (it opens by itself once while the microphone is not allowed yet). The layout is the viewer's own choice and is remembered in the
browser: **Automatic** (equal tiles, and a screen share becomes the big picture with the people in a strip, as in Meet), **Tiles**
(equal tiles always), **Speaker** (the person who speaks, with a delay so a cough does not switch it) and **Sidebar**. Each tile
has a pin button; a pinned tile is always the big one. The layout only arranges what is shown: it does not touch the recorders.
A guest the host lets in from the lobby joins the conversation automatically. Recording is a second step, the **Devices** popover.
Participants join through the same invite link as for recording; there is no second link and no account.
The interface is available in English and Polish.
When the three variables are not all set, the room page says so on every device ("The conversation is off on this server"; the
host's version names the variables), the invite text no longer promises a conversation, and the collector prints a startup
warning. Everybody is still recorded; they just cannot see or hear each other in the page.

- **Server.** `POST /api/sessions/:sid/call-token` (an `active` participant of a session that has not ended; 30 a minute per
  participant) returns a LiveKit access token (HS256 JWT signed with the API secret), the signalling URL, the room
  `sr-<sessionId>` (one room per session, created by LiveKit on the first join) and the participant's identity (their
  participant id). The token lives `LIVEKIT_TOKEN_TTL_SECONDS` (2 minutes by default: it is only needed to connect or
  reconnect, and the page asks again). A person waiting in the lobby, removed or gone gets `403` (`not_admitted`, `removed`, `left`).
  Everyone may publish microphone, camera and screen, may subscribe and may send data messages (a guest's client sends the
  host the level of its microphone once a second, ADR 0002), nothing else. The host additionally gets
  `roomAdmin`. Nobody gets `hidden` or `recorder`. The API secret never leaves the server; the
  browser only ever sees its own short-lived token. The page's Content-Security-Policy allows connections to that one
  LiveKit origin (`connect-src`) and no other. When the three variables are unset the endpoint answers `503`, the policy
  stays `connect-src 'self'`, and the `livekit-client` code is not even downloaded: the LiveKit client is loaded only
  when someone presses **Join the conversation**.
- **Deployment.** Point `LIVEKIT_URL` at your LiveKit server (the key and secret come from its configuration, for
  example `keys:` in `livekit.yaml`). Keep them in the environment or in your secret store, never in the repository.
  The server needs the usual LiveKit ports open (443 for `wss://`, 7881/tcp, 7882/udp, 3478/udp, 5349/tcp for TURN/TLS).
  A complete, reviewable server setup for a single VPS that already runs a native `livekit.service` and nginx (config and
  resource limits for the existing service, an additive nginx block for `wss://`, certbot, an install script that is a dry
  run by default, firewall card, co-hosting limits and a real-network proof script) is prepared in
  [`deploy/livekit/`](deploy/livekit) and described in [docs/livekit-server.md](docs/livekit-server.md); nothing in it is applied
  by itself. A host that already splits 443 with an nginx `stream` (ssl_preread) is detected (`EXISTING_STREAM_SPLIT`, default `auto`)
  and planned with one root step, no DNS, ACME or nginx change.
- **Headphones and echo.** The recorded microphone is always raw. The call sends a separate capture of the same device with echo
  cancellation and auto gain on, with or without headphones, so the remote voices do not re-enter the call and a quiet or
  hissing microphone arrives levelled and clean (S-1218: with headphones it used to send the raw microphone, hiss and all; see
  `docs/call-audio.md`). Only when the browser applied that processing to the recorded track too (it can share it between two
  captures of one device) does the call send the raw microphone instead, joined muted without headphones and told to use them;
  unmuting is one click. A call-only device always uses the processed capture and joins unmuted.
- **Noise suppression.** The call removes background noise (a fan, a hissing microphone or preamp) with RNNoise, a small speech
  network run in an AudioWorklet with WebAssembly (`lib/call-denoiser.ts`, `@sapphi-red/web-noise-suppressor`, served from this
  origin, nothing leaves the browser). It runs after the browser's own noise suppression, which stays on: the browser's alone leaves
  a hiss floor, and a measured alternative with the browser's off and RNNoise alone let more noise through than the two together
  (`docs/call-audio.md`). RNNoise takes about 6 dB of level with the noise; the sound stage gives those back while it runs.
  "Noise suppression" in Sound switches it out and in at once, without re-publishing; where it cannot run (no AudioWorklet or
  WebAssembly, a load that fails or takes over 3 s) the browser's own is what remains and the switch says so. The recording is not
  touched.
- **Sound settings.** In the conversation card, "Sound" has the noise suppression switch, a slider for your own microphone (0 to
  1000 %, 100 % is no change) and one for everyone you hear plus one per person (0 to 300 %). Both microphone controls act on a
  Web Audio stage between the call's clone of the microphone and what is published (`source -> RNNoise -> gain -> limiter ->
  destination`, `lib/call-audio-graph.ts`, 48 kHz, one channel): the others hear it at once, the recorder never sees it and the
  recorded file is unchanged. Where the browser cannot build the stage (no Web Audio, a context that stays suspended) the
  microphone is sent as it is and the slider is disabled with a note. The listening sliders use LiveKit's Web Audio mixing
  (`webAudioMix`), the only way to go above 100 %, and are kept per display name. All of it is stored in this browser
  (`localStorage`, key `syncrecord.callAudio.v1`); a microphone gain saved before S-1218 is dropped once, as it made up for the raw
  microphone the call no longer sends.
- **Take bar.** There is no "Start recording" button outside a running take. The host sees **Start take** and **Stop
  take**, who is ready, recording or call only, and how many takes are done. In setup a guest sees "You are ready: your
  recording starts by itself when the host starts a take"; once the microphone is open, the recording
  of every guest starts by itself for each take, also for a guest who comes in while a take runs. A guest who stopped their own recording
  mid-take, or whose microphone is not open, sees a banner with what is still missing and a **Start recording** button (a late start). The recording
  card's own stop button is **Stop my recording only** (secondary): it stops only that person's tracks and the take goes
  on. After a stop each person sees "Take N saved" with their upload progress; the host sees who is still sending before
  ending the session. A take left running for 2 hours shows the host a warning, because post-production jobs wait while
  a take runs. **End session for everyone** is a secondary button, with a confirmation, in the host's Takes card; a host on
  a call-only device gets the take controls and End session too.
- **Moderation.** The host sees seats ("3 of 4 seats"), the lobby and lock switches, the waiting list with **Let in** and
  **Deny** (Deny asks for confirmation), **Mute everyone**, and **Mute** and **Remove** for each person (removal keeps what
  the person recorded so far). Roster rows show whether a person is in the conversation and whether they are muted; this is
  taken from the host's own conversation connection, so it shows only while the host is in the conversation. When a mute
  changes nothing the host sees a notice ("<name> is not in the conversation" or "<name>'s microphone is already off"). A person
  waiting in the lobby is announced to the host by a banner at the top ("<name> wants to join · Let in · Deny"), a count in
  the page title and an optional chime. A guest waiting in the lobby, denied, removed or gone sees a screen that says so:
  "You left the waiting room" with **Ask to join again** (Leave in the lobby asks for confirmation), "The host did not let
  you in", "You were removed". A guest who left a seat they held comes back with **Join the room again** (`POST /rejoin`).
  A person who left the lobby before being admitted, was denied or was removed can open the join form again from the
  invite link and joins as a new participant (new id and token); the old record stays, and their old local recordings can
  be uploaded with the old token only while it still works. The lobby and the room lock are the control: the host can deny
  again, lock the room or turn the lobby on.
- **Devices that are not recorded.** A browser that can join the conversation but cannot record (ADR 0001, D7) shows the
  conversation card and a short notice only (it says to open the link in Chrome or Edge on a computer to be recorded), and
  the roster marks it "call only". The host sees a hint naming the call-only participants who will not be recorded.
- **Microphone and upload notes.** One short banner per microphone state (silent, quiet, too loud) with what to do, an
  explanation once when there are no headphones, and a calm line while uploads are slowed to keep the conversation smooth.

### Running the room (collector API)

The decisions are in [ADR 0001](docs/adr/0001-conversation-layer.md). What the collector enforces:

- **Seats.** A seat is an `active` participant; there are four (`MAX_PARTICIPANTS`). A participant's status is `waiting`
  (in the lobby, no seat), `active`, `left` or `removed`. Seats are freed by the host removing someone, by `POST /leave`,
  and by abandonment: a guest (never the host) with no declared track, no open event stream and 5 minutes since their last
  request is treated as gone when a seat is needed. A guest who has recorded something keeps the seat while offline.
  `POST /join` answers `409` `session_full`, `session_locked`, `join_limit` (24 joins ever per session) or `lobby_full`
  (8 waiting). A known participant who left a seat they held comes back with `POST /rejoin` and their own token, also when
  the room is locked. One who left the lobby before being admitted, was denied or was removed gets `403` there (`not_admitted`
  or `removed`) and can only join again through the invite link as a new participant, through the lobby and the lock.
- **Lobby and lock.** `PATCH /settings {lobby?, locked?}` (host). With the lobby on, `POST /join` creates a `waiting`
  participant; the host admits (`POST /participants/:pid/admit`, needs a free seat) or denies. A person in the lobby may only
  read the view, listen to events and leave; everything else is `403 not_admitted`. Only the host sees the lobby in the roster.
- **Takes.** `POST /take/start` and `/take/stop` (host) move one persisted state machine: idle, recording(n), idle. `409`
  `take_running`, `no_take`, `session_ended`. Each change is a `take` event; ending the session closes a running take.
  The manifest gets `takes: [{number, startedAtServerMs, endedAtServerMs}]`.
- **Moderation (host).** `POST /participants/:pid/mute`, `/participants/mute-all` ask LiveKit to mute microphones
  (`503 call_disabled` without a call, `502 call_unavailable` when LiveKit does not answer); a participant can unmute
  again. The answer lists the muted participants (`muted: [...]`); when a single mute changes nothing, `muted` is empty
  and `skipped` says why (`not_in_call` or `mic_off`). `POST /participants/:pid/remove` frees the seat, sends the person a final `you` event and closes their event
  stream, and removes them from the LiveKit room. A LiveKit failure never blocks a removal: the collector is the authority,
  and for `LIVEKIT_TOKEN_TTL_SECONDS` after a removal it checks the room every 5 seconds and removes the person again if a
  cached token brought them back. A removed person keeps what they recorded: `PUT data`, `finalize` and `GET` of tracks they
  already declared still work, new tracks, status and call tokens are `403 removed`. The manifest keeps their tracks with
  `status: "removed"` (or `"left"`); a person who left or was removed without recording anything is left out.
- **Rate limits.** See `RATE_LIMIT` and `TRUST_PROXY` above. The collector prints a warning at startup when `HOST` is not a
  loopback address and `SESSION_CREATE_KEY` is unset: anybody who can reach it could create sessions and use up your
  media server's minutes.
- **Post-production.** While a take runs, heavy jobs wait (`POST_HOLD_DURING_TAKE`), the full edit of a short included.

Tests of the LiveKit side: `tests/unit/livekit-admin.test.ts` checks every request the collector sends to LiveKit against
the SDK's own token verifier; `npm run test:integration` runs the same calls against the real server binary
(`LIVEKIT_E2E_BIN="$(bash scripts/fetch-livekit-server.sh)" npm run test:integration`; skipped when the variable is unset).

### How the conversation relates to the recording

The conversation is a second consumer of the same devices, never a second capture and never part of the recording path:

| | Recording (unchanged) | Conversation |
| --- | --- | --- |
| Source | The microphone, camera and screen the browser opened (`getUserMedia`, `getDisplayMedia`) | A **clone** (`MediaStreamTrack.clone()`) of exactly those tracks: same device, same raw settings, no second picker, no second permission |
| Where it goes | `MediaRecorder` to OPFS, uploaded to the collector | LiveKit, live only |
| Quality | Full quality, independent of the network (camera 1280x720, a screen at most 1920x1080 at 15 fps) | One layer per picture, no simulcast: the camera scaled to 960x540 at 25 fps (800 kbit/s), a screen at 15 fps (2.5 Mbit/s); the bitrate adapts to the network |
| Mute / camera off / leave | Never affects it | Changes only the clone (`enabled` flag of the clone) |
| Failure (token, LiveKit down, network) | Keeps recording | A message on the Conversation card; nothing else changes |
| Stored? | Yes, per participant, in the manifest | No. LiveKit does not record: no egress, no composite |

Consequences you can rely on:

- Start, stop, the microphone and headphones steps, markers, the clock handshake, crash recovery and the manifest are not
  touched. The master recordings are the per-participant local files, exactly as before.
- The screen you record is the screen you show in the conversation (one picker, one capture); stopping the share ends
  both. Your own screen is not drawn back to you.
- The conversation continues between takes. Ending the session (by the host) leaves everyone's call.
- Devices are released when the conversation is left (the red button), when the participant leaves or the session ends, and when the
  tab closes (`pagehide`): the call's clones, the processed microphone copy, the sound stage, the studio's clone of the camera, the
  preview capture and a screen share nobody records all stop, so the browser's camera light goes out (S-1218). While a take
  records, the recorders keep their own devices until their last chunk is written; leaving the conversation during a take does
  not touch the recording, and the previews do not open again afterwards. "Allow microphone and camera" (or joining again) opens
  them again. Whatever new audio or video processing the call gets must stop its tracks from `MicGainGraph.close()` (called by
  `Call.release` on every unpublish, replacement and leave) or from `CallCapture.release()`; there is no other hook.
- Camera in the conversation follows "Record my camera": without a recorded camera there is nothing to send.
- Echo: the recorded microphone is raw on purpose (no echo cancellation), because it is the master recording. Headphones help
  the recording. The call sends a separate capture of the same device with echo cancellation and auto gain on (and noise
  suppression, see above), so the other side does not hear themselves; the recording is not touched. If the browser shares the
  processing between the two captures, the call sends the raw microphone, joined muted without headphones, and the participant is
  told to use headphones.
- Not covered here: a participant whose browser cannot record (not Chromium, a phone) takes part in the conversation as
  "call only" and is not recorded: there is no recording setup on that device and no track of theirs in the manifest.

### Shared virtual studio (optional)

The host can pick one of five studios as a session setting (the Studio button in the call toolbar); everybody picks one of five seats, and the collector keeps two people off one seat. Each person is cut out of their camera by a local model in the browser (MediaPipe selfie segmentation, WebAssembly, no network call, served from this origin) and shown over the picture of their seat, in the call and in the pre-join preview. While a studio is on, a second recording `studio.mkv` (or `studio.webm`; VFR, 1280 x 720) is made beside the raw `camera.mkv` (or `camera.webm`); the raw file is made exactly as without a studio. The manifest names the studio track with `studio: { id, seat }`. If the machine cannot keep up, the studio recording lowers its frame rate, then stops, then the studio in the call turns off for that person; the raw recording is never touched. Decision, policy change and fallback details: `docs/adr/0001-conversation-layer.md` (D17).

**In the editor** a project made from a session with studio recordings shows the studio as a scene of the episode: each person as recorded in the studio, over their seat. It is the default look of such a project; "Studio" and "Plain tiles" switch the whole episode, a fragment (the scene list, the timeline selection or its context menu) or back, with undo. Where a person's studio recording is missing for part of a take (it started late, stepped down to off, changed studio or seat, or the person had none), the camera shows there and the fragment says so. The export uses the studio files where they exist and the camera everywhere else; the camera and studio recordings themselves are never changed. See ADR 0001, D18.

## Telemetry

Off by default. Nothing is sent, no connection is opened and the build contains no key or host unless the operator sets both
`POSTHOG_KEY` and `POSTHOG_HOST` (an `https://` origin; `http://` only for localhost) in the server's environment. The
repository, the web bundle and the Docker image carry neither; the browser never talks to PostHog (there is no PostHog SDK
in the web app, so there is no autocapture, no session recording and no page-view tracking).

When enabled, the server sends exactly these events (session lifecycle and errors only), each as one request to `POSTHOG_HOST/capture/`, fire-and-forget with a
3 s timeout:

| Event | Properties |
| --- | --- |
| `session_created` | none |
| `session_joined` | `participants` (a number, including the host) |
| `recording_started` | `audio`, `camera`, `screen` (three booleans: which kinds the participant records) |
| `recording_stopped` | none |
| `session_ended` | `participants` (a number); sent once per session |
| `project_ready` | none (the post-production project finished preparing its media) |
| `remux_failed` | none (a track could not be turned into its final file) |
| `job_failed` | `kind` of the post-production job (for example `transcribe`) |
| `server_error` | `error`: class name of an unexpected request error, not its message |

Every event also carries a random id generated at each server start (it identifies no person and no recording),
`$process_person_profile: false` and `$geoip_disable: true`. Never sent: audio, video, frames, transcripts, names, emails,
session or participant ids, file names, paths, error messages, IP addresses of participants (the server's own address is
what PostHog sees, so also switch on "Discard client IP data" in the PostHog project). The set of events is a closed list in
`src/server/telemetry.ts`; adding one is a code change.

## How it works

```mermaid
flowchart LR
  subgraph browser[Each participant's browser]
    GUM[getUserMedia / getDisplayMedia] --> REC[MediaRecorder per kind]
    REC --> OPFS[(OPFS: one file per chunk)]
    OPFS --> UP[Background uploader]
  end
  UP -- "PUT bytes at offset, SHA-256" --> COL[Collector]
  browser -- "clock handshake, presence (SSE)" --> COL
  COL --> ST[(Local disk or S3-compatible)]
  COL -- "after session end: ffmpeg -c copy" --> OUT[audio .webm / camera, screen .mkv or .webm + manifest.json]
```

**Chunks are not standalone.** `MediaRecorder` slices of one recording only make sense in order and only the first one
carries the container header (EBML, for WebM and Matroska alike); losing it loses the track. So each recording is treated as one append-only byte stream:

- Locally, every chunk is a separate OPFS file that is written whole and closed before the next one, so a killed tab
  loses at most the chunk in flight. A chunk file is named by its index and the byte offset it starts at
  (`c000012_389120`), so the chunks left after the confirmed ones were removed still describe themselves; only an
  unbroken run of them counts. A chunk the storage refuses is held in memory (up to 256 MiB per recording, then that
  recorder stops and says so): it uploads from there and is written when room returns, but it is lost if the tab is
  closed before it uploads.
- What the collector confirmed (stored, checksum verified) is removed from OPFS after every upload request; a finished
  upload keeps only the recording's metadata, for a week, so the session page still lists it. Opening a session frees the
  same way what earlier versions kept of uploaded recordings in every session. `navigator.storage.persist()` is asked
  for when a recording starts; Chrome answers it by itself from how the site is used.
- The collector accepts bytes only at the current end of a track (`PUT .../data?offset=N` with a SHA-256 header). A gap is
  answered with `409` and the offset to resume from, a repeated or overlapping request is trimmed to the new bytes, and a
  corrupted body is refused. The uploader therefore always asks the collector how many bytes it holds and continues from
  exactly there, which is also how recovery after a crash works. The collector rebuilds the byte count from the stored
  parts after a restart.
- Requests are 1 MiB at full speed. While a take runs and the call is connected, all recordings of a participant share one
  upload budget (ADR 0001, D10): 256 KiB requests, sent one after another as the budget allows, so the uplink sees short,
  evenly spaced requests instead of bursts. The budget starts at 96 KiB/s, grows by 16 KiB/s every 2 s up to 192 KiB/s
  while the uplink is free, and halves (down to 32 KiB/s) when the call's own video is held back by the bandwidth estimate
  or its round trip rises 100 ms above the lowest of the last minute. A poor or lost call pauses the upload; the end of the
  take sends the rest at full speed. Nothing leaves the device before the collector confirmed it.
- After the session ends the parts of each track are joined in order and remuxed with
  `ffmpeg -c copy -cues_to_front 1`. Chunked `MediaRecorder` output has no duration and no seek index; this adds both
  without re-encoding.

**Clock.** Before recording, and every 60 s while recording, the client exchanges NTP-style samples with the collector.
The sample with the smallest round trip gives the offset. A track's start time is the moment of the recorder `start`
event, converted with the offset. A short beep plays when recording starts, and the host can trigger a beep for everyone
at a scheduled server time. With headphones the beep does not reach the microphone, so the UI also asks for one clap.

**Recording basis and visibility.** Nothing is recorded until the host starts a take (the host's page does it by itself when the
second person joins, unless the host switched auto take off) or the participant clicks "Start recording" in the take banner of a
running take. The app shows no consent box and no recording notice: the invite link is what informs a guest, and joining through it
is the basis. Every participant sees the roster with who is recording which tracks. The collector stores the version of that basis
(`consentVersion`, currently `2026-12-link-notice`) and the time per participant in the manifest.

**Headphones.** Browsers have no headphone API. The pre-join screen and the devices popover have an optional "I am wearing headphones"
toggle, pre-set from device names (AirPods, Headphones, Headset and similar, re-checked when devices change) with a plain note that
this is a guess; your own choice always wins. A separate test plays a quiet tone and listens on the microphone to detect speaker
bleed. Nothing here blocks joining or recording, and the call sends the same processed microphone with or without them.

## Development

```sh
npm run dev:server   # collector with reload (needs the env vars above)
npm run dev:web      # Vite dev server, proxies /api to http://127.0.0.1:8080
npm run check        # typecheck, lint, unit tests
```

### Acceptance tests (end to end)

From a clean checkout, on Linux with `ffmpeg` and `ffprobe` installed:

```sh
npm ci
npm run build                          # the e2e run starts the built collector from dist/
npx playwright install chromium        # once; or attach your own browser, see below
npm run test:e2e
```

`npm run test:e2e` starts, for the duration of the run and on loopback only:

- the built collector on port 18750 (`E2E_PORT`) with a throw-away data directory, a stand-in speech engine, the
  conversation switched on, the lobby off and auto take off (`LOBBY_DEFAULT=off`, `AUTO_TAKE_DEFAULT=off`; a spec about admission or
  auto take switches it on for its own session);
- a real `livekit-server` with throw-away keys on port 17880 (`LIVEKIT_E2E_PORT`; the next three ports are the supervisor's control port
  and the media ports, so one base port isolates a run: two runs on one machine need different `E2E_PORT` and `LIVEKIT_E2E_PORT`). The
  binary is `LIVEKIT_E2E_BIN` when you set it, else the official release that `scripts/fetch-livekit-server.sh` downloads
  into `.cache/livekit` and checks against a SHA-256 pinned in the script (cached: later runs need no network). The
  release exists for Linux amd64 and arm64. On another system the run **fails** with that reason instead of skipping the
  conversation specs: install `livekit-server` yourself (macOS: `brew install livekit`) and set `LIVEKIT_E2E_BIN`.

The same steps run on every pull request in `.github/workflows/e2e.yml` (`npm run check`, `npm run build`, this suite;
failed runs upload `test-results/` with the Playwright traces and the HTML report).

Browser. The specs launch Chromium themselves with fake camera, microphone and screen-picker flags
(`FAKE_MEDIA_ARGS` in `tests/support/room-e2e.ts`), or an installed Chrome with `E2E_BROWSER_CHANNEL=chrome`. To attach to a
Chromium you started yourself, set `E2E_CDP_URL` to its debugging endpoint. Start it with the same flags:

```sh
google-chrome --headless=new --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)" \
  --use-fake-device-for-media-stream --use-fake-ui-for-media-stream \
  --auto-select-desktop-capture-source="Entire screen" --autoplay-policy=no-user-gesture-required
E2E_CDP_URL=http://127.0.0.1:9222 npm run test:e2e
```

Some specs need a participant whose Chrome flags differ (flags belong to the browser, not to a context). By default the specs launch
that browser themselves with a file that ffmpeg makes, so `ffmpeg` must be installed; to attach to your own, start it like the one
above with one more flag and set the variable:

- `E2E_NORMAL_CDP_URL` (`call-audio.spec.ts`, `call-sound.spec.ts`, `not-recording.spec.ts`): a microphone of speech level,
  `--use-file-for-fake-audio-capture=<wav>` with a sine tone at about -12 dBFS. (Chrome's default fake microphone is full scale,
  which the level policy flags as clipping.)
- `E2E_QUIET_VOICE_CDP_URL`, `E2E_LAPTOP_VOICE_CDP_URL` and `E2E_SILENT_CDP_URL` (`call-audio.spec.ts`, `call-sound.spec.ts`,
  `quiet-mic.spec.ts`): speech (the sentence of `tests/smoke/polish.flac`) peaking at -52 dBFS (too quiet for the recording) and at
  -36 dBFS (a built-in laptop microphone at a normal distance, which must not be flagged), and digital silence. The mic warning is
  about a person speaking, so these are voices: the call's noise suppression removes a steady tone. In `call-sound.spec.ts` the quiet
  voice is lifted by the call's auto gain and by its owner's slider, a voice is made louder by the listener, measured at the speakers
  (Web Audio destination), and the recorded file stays quiet.
- `E2E_BUSY_CDP_URL` (`call-upload-policy.spec.ts`): a camera that records with real data rates (about 170 KiB/s of VP9 before S-1160),
  `--use-file-for-fake-video-capture=<y4m>` with video noise. Chrome's own test pattern uploads at about 55 KiB/s and would prove nothing.

Everything runs with one worker because the participants share the machine, and without retries: a test that needs a retry
is a flake to fix. The browser is software-rendered with fake devices, up to four encoders and a LiveKit room at once, so
the default 5 s of `expect` is too short; `playwright.config.ts` sets 20 s for UI checks (waits that are slower by nature, such as
the start of a take, state their own limit: 60 s for the recording badge). Measured on a shared 4-core VPS, from the host's click on "Start take" to the recording badge on each page: 0.5 to 1.6 s
(`session.spec.ts` with nobody in the conversation, `call.spec.ts` and `call-dead-server.spec.ts` with both participants in it; one or two
runs of each, one machine, load from other work moved the numbers more than the conversation did; older numbers from the per-person
"Start recording" button, 4.4 to 11.1 s, no longer apply). Every spec that starts a take prints its own measurement (`take start` in the run output and in the
report annotations).

What runs (`tests/e2e/`):

- `session.spec.ts`: the recording itself. Two participants record, one loses the network, one renderer is killed and resumes,
  the host ends the session while the guest still records; the collector's tracks are remuxed, seekable and described by a valid
  manifest; post-production of the result.
- `call.spec.ts`: the conversation next to a take. Two browsers join the LiveKit room, see each other, mute, switch the camera
  off and leave; the recorded tracks (audio not silent, camera not black) are unaffected.
- `call-dead-server.spec.ts`: invariant I1 of [ADR 0001](docs/adr/0001-conversation-layer.md). The `livekit-server` process is killed
  with SIGKILL in the middle of a take: both recordings stay complete, the call card shows the "conversation closed" message
  without an uncaught exception, and the same person can join again after the server is started again.
- `take.spec.ts`: host-controlled takes. The host starts and stops two takes; the ready guest records by itself, one who is not ready
  joins late, a stop returns everyone to the running conversation; a guest's reload, a cut event stream and their own Stop never start
  a recording.
- `moderation.spec.ts`: lobby (admit, deny), lock, the four seats, and removal: the removed guest's call ends, their recording so far
  is uploaded and kept, and neither the collector nor the media server lets them back in with the tokens they hold.
- `call-mute.spec.ts`: the host mutes one guest and then everyone on the real server; the guest sees it and unmutes; the recorded
  audio over the muted period is unchanged.
- `call-only.spec.ts`: a browser without the origin private file system joins the conversation only, as "call only", outside takes and the manifest.
- `call-screen.spec.ts`: a screen shared before a take is recorded from the same capture (one picker), outlives the take and ends on stop.
- `call-audio.spec.ts`: the call's processed microphone next to the raw recorded one; the quiet-microphone warning and its dismissal.
- `quiet-mic.spec.ts`: without headphones, a voice at the raw level of a built-in laptop microphone is not called quiet while the
  call carries it at a normal level; a voice far too quiet for the recording is, and a microphone of digital silence gets "we hear nothing".
- `call-upload-policy.spec.ts`: during a take with the call connected the upload stays within the shared budget (its ceiling plus one
  request) in requests of at most 256 KiB; after the stop everything uploads.
- the post-production specs (`editor`, `export`, `layout`, `clips`, `timeline`, ...) below, which start from a synthetic session.

Writing a new spec with several browsers: `tests/support/room-e2e.ts` has the building blocks (create a session, join N guests in
separate contexts with fake media, set the recorders up, join the conversation, wait for tiles, start a take, end the session,
read the manifest and check the recorded files for silence and black frames; Playwright traces of a failed test are kept) and
`tests/support/livekit-control.ts` kills and restarts the media server from a test.

`tests/e2e/editor.spec.ts` starts from a synthetic session written to the collector's storage (it needs `ffmpeg`), signs
a host token with the fixed `E2E_SECRET` of `playwright.config.ts`, and drives the cutting tools on the project page:
prepare, transcribe with a stand-in speech engine, delete, undo and redo, reload, silences, preview render. It needs no
fake media devices, so any Chromium works, also one attached with `E2E_CDP_URL`.

`tests/e2e/export.spec.ts` renders an MP3 of an edited program from the page, downloads it and checks its length against
the kept time, checks that the player, transcript and cuts survive the removal of the preview media after the export, and
deletes the export. `tests/e2e/layout.spec.ts` uses a two-camera session: it changes the layout, shape and background
and checks the live preview's geometry, edits and resets a scene by hand, undoes the layout with the keyboard, reloads,
seeks the preview with the test hook, cancels a 4K export and renders a vertical one.

`session.spec.ts` also has the guest share a screen (the browser must auto-select a capture source, which `FAKE_MEDIA_ARGS` does)
and, during the take, stop that share and share again (a second screen track); set `E2E_SCREEN=0` to leave the first screen track out.

### The full edit with the real renderer (on demand, not in CI)

`tests/unit/studio-render-real.test.ts` orders the full edit of an approved short from a synthetic two-person session (a compilation of three
excerpts with an episode edit inside one) and renders it with the real Remotion worker of the SyncHQStudio repository, with the 3D card on and off.
It is skipped unless `STUDIO_REAL_COMMAND` is set. Prepare the worker once (`npm ci`, then `npm run worker:syncrecord-short -- prepare`, which bundles the
composition and fetches the headless browser into that checkout), then:

```bash
STUDIO_REAL_COMMAND="node --require /path/to/SyncHQStudio/node_modules/tsx/dist/cjs/index.cjs /path/to/SyncHQStudio/src/scripts/syncrecord-short/worker.ts" \
SYNCRECORD_BUNDLE_DIR=/path/to/bundle  STUDIO_REAL_OUT=/some/dir \
npx vitest run tests/unit/studio-render-real.test.ts
```

It needs 6 GiB of free memory (the test refuses otherwise) and about three minutes per render on four cores. It checks the length (the segments less the
overlaps plus the 2.5 s end card), the format (1080x1920, 30 fps) and the sound against the picture (the tone and the flash of four events, within one
frame), and writes the MP4s and `real-render.json` into `STUDIO_REAL_OUT`. Synthetic recordings only. The same job with a stand-in worker is covered in CI by
`tests/unit/post-studio-render.test.ts` (`tests/support/fake-studio-worker.mjs`).

### Studio pass and studio load (on demand, not in CI)

Two specs measure the shared studio (ADR 0001, D17 and D18) with the real pipeline; both are skipped unless their variable is set, so the
normal run and CI do not see them. They are for a machine whose result is the question (a computer with a graphics card, a weak laptop,
this VPS), not a gate.

- `studio-load.spec.ts` (`STUDIO_MEASURE=1`): what the studio costs in a call of 2 and of 4, studio off and on.
- `studio-pass.spec.ts` (`STUDIO_PASS=1`): one pass from the call to the exported episode. Two people join, the host picks the loft studio, each
  takes a seat, one take, the session ends, the project is made, the editor opens in the studio look, the preview shows the studio picture
  (`data-via="studio"`) at five instants, one fragment goes to plain tiles and back, and the whole episode is exported in the studio look and in
  plain tiles (`youtube-1080p30`). It prints one line `STUDIO_PASS {json}` (also appended to `$STUDIO_PASS_OUT/studio-pass.jsonl`): the camera
  rate the browser delivered, the studio worker's busy share, model and drawing time per frame, the level of each person every 2 s, the studio file
  of each person against their raw camera file (length, frame rate, largest gap, missing frames, the gaps over 0.5 s with their place), the "studio
  missing" notices of the editor, the preview's `data-via` at each instant and the lengths of the two exports. Five frames of each export, the
  editor and a 20 s clip of the studio export go to `$STUDIO_PASS_OUT`.

Camera: the studio needs a person in front of the camera, which Chrome's default test pattern is not. Chrome's fake camera plays a file
(`--use-file-for-fake-video-capture`, `.y4m` or `.mjpeg`); the frame rate of the file is the camera's rate (the load of the studio is once
per camera frame, so a slower file is a lighter load). Make the file from any head-and-shoulders clip, for example at 10 frames a second:

```sh
ffmpeg -i person.mp4 -vf "fps=10,scale=1280:720,format=yuv420p" -r 10 camera-10fps.y4m
```

```sh
STUDIO_PASS=1 STUDIO_PASS_CAMERA=camera-10fps.y4m STUDIO_PASS_RATE=10 STUDIO_PASS_TAKE_S=65 STUDIO_PASS_OUT=studio-out \
  E2E_BROWSER_CHANNEL=chrome E2E_HEADED=1 npx playwright test tests/e2e/studio-pass.spec.ts
```

| Variable | Meaning |
|---|---|
| `STUDIO_PASS_CAMERA` | The camera file (required, unless `E2E_CDP_URL` attaches a Chrome started with `--use-file-for-fake-video-capture`). |
| `STUDIO_PASS_TAKE_S` | Length of the take in seconds (default 65). |
| `STUDIO_PASS_STAGE` | `record` stops after the recording and its numbers (a quick rate sweep); `full` (default) goes on to the editor and the exports. |
| `STUDIO_PASS_OUT` | Where the pictures and the JSON line go (default: the test's output folder). |
| `STUDIO_PASS_RATE` | A label for the file's frame rate, copied into the JSON line. |
| `STUDIO_PASS_EXPECT_FULL` | `1`: fail when the studio was not on before the take or left level `full` at any sample. |
| `STUDIO_PASS_SYNC_SOURCE` | A person clip (mp4; needs `STUDIO_PASS_RATE`, which then is the camera's real rate): the camera and the microphone are made from it with a **sync event** every 6 s (a 150 ms white flash and a 40 ms click at the same instant, `tests/support/sync-media.ts`). The JSON line gets a `sync` block: where the flash and the click are in the plain export and in the studio export, per event (`studioMinusPlainMs`, the studio picture against the plain picture at the same sound; the resolution is one frame of the 30 fps export, 33 ms). It also gets `studioPlacement` (ground truth of the placement from the raw files: `placedMs` is where the project puts a studio file in the camera file, `realMs` where the flash says it is, `errorMs` the difference). |
| `STUDIO_PASS_SEAT_CHANGE` | `1`: at half of the take the host changes seat, which starts a second, late studio segment (needs `STUDIO_PASS_SYNC_SOURCE` to be measured). |
| `E2E_HEADED` | `1`: a visible browser window (headless Chrome may throttle timers on some machines, which falsifies a load measurement). |
| `E2E_SYNTH_MIC` | `1`: the microphone is a tone made in the page, for a machine whose system blocks Chrome's fake microphone (macOS without a microphone grant); the camera stays the fake camera. |

Measured once on a 12-core VPS without a graphics card (Chrome 156, SwiftShader, host and guest in a browser each, a 13 s head-and-shoulders
clip as the camera, one take of 65 s, 1 Playwright worker): the studio stayed at level `full` for the whole take at a camera of 10, 15 and
20 frames a second (model about 15 ms, drawing about 16 ms per frame, worker busy 0.3, 0.45 and 0.6) and fell to `recording-reduced` after
18 s at 25. A browser that runs under a CPU quota of two cores (a service started by a task runner) is not a fair test: the model then takes
0.6 to 5 s a frame and the studio is off within 40 s at any rate. Read the `GPU` line and the load average before trusting a number.

Every run of both specs logs one `GPU {json}` line from `SystemInfo.getInfo`: the renderer string says whether the browser drew with a graphics
card (`ANGLE (Apple, ANGLE Metal Renderer ...)`, `NVIDIA`) or with the processor (`SwiftShader`, `llvmpipe`). Read it before reading any number.

### Participant load (on demand, not in CI)

`tests/e2e/participant-load.spec.ts` measures what a recording call costs the machines of two participants, so that a change that is meant to
lighten them (the capture size, the encoders, the upload policy) can be compared with the code before it. It is skipped unless
`E2E_LOAD_MINUTES` is set, so the normal run and CI do not see it. Two people join in two browser contexts with a fake camera, microphone and
screen; the host shares a fake screen of 3600x2338 (a Retina laptop) before the take and for all of it; the take runs `E2E_LOAD_MINUTES`
minutes (use 10 or more for a real run, 1 is a smoke test); then everything uploads, the session ends, the recordings are checked, and the
project's conform runs. It measures:

1. **CPU**: `SystemInfo.getProcessInfo` of the browser at the start of the take, every 30 s, at the stop and after the drain: CPU seconds and
   average cores per process type (`browser`, `renderer`, `GPU`, services) over the take, next to the same for the call alone and for the drain,
   the main-thread time of each page, the busy cores of the whole machine and its load average. The call's encoders (`getStats`: implementation,
   resolution, rate, `qualityLimitationReason`, encode time) and the settings of the camera and screen capture are listed with it.
2. **Uploads**: every upload `PUT` of each page (count, size minimum, median and maximum, bytes per second over 10 s windows, the highest
   second, the most requests at once), and after the stop the time until the last one ended and until the recording panel shows everything
   uploaded.
3. **Preview continuity**: a `requestVideoFrameCallback` loop on the page's own camera preview and on the other participant's camera (the shared
   screen on the guest's page): frames, the longest gap between two shown frames, the gaps over 1 s and over 0.5 s with their place in the take.
4. **Integrity**: after the end of the session every manifest track is `ok` with a file, `ffprobe` of each (container, codec, size, duration,
   frame intervals), the project is created, and the conform job must end `done` with all its duration checks in tolerance.

It prints a table and writes one JSON file (`E2E_LOAD_OUT`). To compare two commits, run the same command in a checkout of each (built), on the
same machine, with the browser started the same way, and compare the two files. The host is not quiet, so read `loadAtStart`, `loadAtEnd` and
`cpu.every30s[].hostCores` of each file before the numbers.

The browser needs a camera that records at a realistic rate: Chrome's own test pattern encodes to about 55 KiB/s, below the 96 KiB/s that the
upload policy lets a track send during a take, so it would never show a backlog or a burst. The clip below is a 720p30 picture with motion
and noise that VP9 records at roughly 1 Mbit/s or more (the recorded rate is in `tracks[].bitrate`).

```sh
npm run build                                  # the run starts the built collector from dist/
ffmpeg -y -f lavfi -i "testsrc2=size=1280x720:rate=30" -vf "noise=alls=6:allf=t+u,format=yuvj420p" \
  -t 4 -c:v mjpeg -q:v 4 -f mjpeg camera-720p30.mjpeg
google-chrome --headless=new --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)" \
  --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-video-capture="$PWD/camera-720p30.mjpeg" \
  --auto-select-desktop-capture-source="Entire screen" --autoplay-policy=no-user-gesture-required \
  --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows &
E2E_CDP_URL=http://127.0.0.1:9222 E2E_LOAD_MINUTES=10 E2E_LOAD_OUT=load-before.json \
  E2E_PORT=18950 LIVEKIT_E2E_PORT=17980 E2E_DATA_DIR=/tmp/syncrecord-load \
  npx playwright test tests/e2e/participant-load.spec.ts --workers=1
```

| Variable | Meaning |
|---|---|
| `E2E_LOAD_MINUTES` | Length of the take in minutes; the spec is skipped without it. The test's timeout is this plus 30 minutes. |
| `E2E_LOAD_OUT` | Where the JSON summary goes (default: the test's output folder). |
| `E2E_LOAD_SCREEN` | `off`: the host shares no screen (default: shared for the whole take). |
| `E2E_LOAD_SCREEN_SIZE` | `WIDTHxHEIGHT` of the host's fake screen (default `3600x2338`, the screen of the case that this measures). The browser's headless window keeps its size; only the screen that is captured changes. |
| `E2E_LOAD_STUDIO` | `on`: the studio look is on for both participants (default: off). On a busy machine the studio falls back to the plain call within seconds, see `cpu.studioLevels` in the JSON; it is a measurement for a machine with room to spare. |

The two participants share one browser, as in every spec, so the CPU figures are those of both together (`cpu.perPage` tells the pages
apart by their main threads); the harness's screenshot trace is switched off for this spec because its screencast would be part of the load.
The JSON file records the control groups that hold the browser's processes (`cgroups`): their CPU quotas, how many of the quota's enforcement
periods during the take ended throttled (`throttledDuringTake[].throttledShare`), and their memory and swap. Read it before the CPU numbers: a
browser that is started as a task runner's service runs its renderers and GPU process under the service's CPU quota (2 cores on the node this was
written on; Chrome moves only its own browser process into a scope of its own), and a call with a screen share asks for more than that, so the
quota holds the browser back for most of the take. The CPU totals of such a run measure the quota (about 2 cores for any code); what the code
changes shows in what the browser could not do (`rtc[].limitedSec` of the encoders, the frame gaps, the uploads). The table prints a
`WARNING` line when a quota throttled 10% or more of the periods; compare CPU only between runs of a browser that no quota binds.

## Limits and honest notes

- Recording works in Chromium-based browsers only (Chrome, Edge, Brave). Safari and Firefox (and phones) can join the conversation as call only, without a recording.
- The conversation (see above) needs a LiveKit server you run; UDP and TCP media fallbacks and TURN depend on its deployment.
  A guest who cannot reach it still records normally.
- Rate limiting is in memory, per collector process (`RATE_LIMIT`, `TRUST_PROXY`): it resets on a restart and is not shared
  between processes. There is no session expiry on the collector. Put it behind a reverse proxy and use
  `SESSION_CREATE_KEY` if it is reachable from the internet.
- Tokens are passed in the `Authorization` header. The server accepts a `token` query parameter only in two places: the
  participant token on the live event stream (`EventSource` cannot set headers), and a media token on the project's
  `media/` and `transcript/` files (media elements and downloads cannot either). A media token (`POST
  /api/sessions/<id>/media-token`) lasts at most 12 hours and no longer than the participant token it was asked with,
  is refused everywhere else, and ends when the participant's access is ended. Do not log request URLs on the
  collector's proxy.
- Host access lives in one browser. The credentials of the host (a signed token) are stored in the origin storage of the
  browser where the session was created, so `/project/<id>` opens only there; anywhere else it shows a message saying so
  instead of the join form. To open a project in another browser, click **Open in another browser** on the project page: it
  issues a host claim link (`/claim/<id>#<token>`) that works once and expires after 5 minutes. Opening it stores host
  credentials in that browser and goes to the project. The token travels in the URL fragment, so it is not sent to the
  server or a proxy with the page request, is removed from the address bar on open and is exchanged through a request
  header. A claim link is a bearer secret for the whole session while it is valid: share it only with yourself, and
  treat anyone who sees it within five minutes as able to become host. Someone who runs the server and has lost every
  browser can issue one without a browser: `docker compose exec collector node dist/server/claim-cli.js <sessionId>
  http://localhost:8080` (the second argument, or `PUBLIC_URL`, is the address you open it at; it needs the container's
  `TOKEN_SIGNING_SECRET` and the data volume, so it is as powerful as shell access to the server). Single use is recorded
  in the session record; rotating `TOKEN_SIGNING_SECRET` invalidates every token, claim links included.
- Captions are placed for the whole canvas, not per scene: in the 16:9 screen layout the lower caption line can run under
  the small camera picture in the corner. Where two people speak at once the transcript interleaves their words by time, so
  a caption line can mix both voices; check the captions of such stretches before burning them in.
- Every screen share is its own screen track (`screen.mkv`, `screen-2.mkv`, ..., or `.webm` for a VP8 recording) and is featured for the stretch in
  which it was recorded: the layout there is the screen with the speaker's camera in the corner (on 16:9) and the cameras
  follow the speaker between shares. Where shares overlap, the one that started last is shown; a gap of a second or less
  between two shares is held by the earlier one. The share bar's "share this tab instead" switch is turned off in the
  picker, so a change of window is "Stop sharing" and "Share screen" again (a new, visible segment); a window switch
  inside one share cannot be told apart from the rest of that share. A screen recorded for the whole take (for example a
  video call window kept open from the start) is shown for the whole take: tick **Do not feature the screen** in the
  Layout section to show the cameras instead. Only the microphones decide who speaks, never what is on a screen. Transitions
  are hard cuts, and the vertical shape is a centre crop of the featured picture (no face tracking).
- Recordings that have not uploaded yet live in the browser's origin storage. Clearing site data deletes them, so keep
  them until the collector shows each track as ready. Uploaded recordings are no longer kept on the device, so "Download"
  is offered only while nothing of a recording has left it.
- The S3-compatible driver stores every uploaded part as its own object and streams the remuxed files with multipart
  upload. The automated tests use the local driver; the driver was also tried once end to end (a two-person session,
  remuxed tracks and manifest written to the bucket) against a local SeaweedFS S3 gateway with path-style addressing.
- Only one browser tab per session and device can record; a second tab is asked to wait until the first one is closed.
- A participant who joins twice (for example after clearing site data) is a second participant and, once admitted, holds a
  second seat until the host removes the first one or it is released as abandoned (a guest with no declared track, no open
  event stream and 5 minutes since last seen). The host can remove any participant.
- Remuxing browser output with `-c copy` can log `non monotonically increasing dts` warnings for variable frame rate
  screen captures. The files stay valid and seekable; drift and frame-rate fixes belong to post-production.
- A single collector process owns a session; running several replicas against one bucket is not supported.

## Licence

The fonts and the backdrop photo are third-party assets with their own licences, listed in
[THIRD_PARTY.md](THIRD_PARTY.md).

MIT, see [LICENSE](LICENSE).

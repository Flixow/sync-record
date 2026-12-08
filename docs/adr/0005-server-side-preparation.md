# ADR 0005: The server prepares a recording, in stages, without padding

Status: accepted (S-1160).

## Context

The first long episode (3 h 07 min, two speakers, take 2 with a shared 3600x2338 screen) took 7,094 s to conform and 12,553 s to transcribe on the 6 vCPU server, and the page that started it had to stay open: the browser chained conform → transcript (`prepare-chain.ts`). The conform made every video proxy before the audio the transcript needs, each track was padded with silence or black to the whole 3 h timeline (a second-take track of 1 h 12 min carried 1 h 55 min of padding through every encode and every decode, including the one for the speech engine), the speech engine used 4 of 6 CPUs with one decoder, and the scene plan of the episode page (53 s on that server) ran on the event loop and held every request meanwhile.

## Decisions

### P1. The server starts the preparation

With `POST_AUTO_PREPARE` (on by default) the collector calls `PostProduction.autoPrepare(sid)` after every remux of a track of an ended session. It makes the project (`ProjectStore.create`, which refuses while a track is still pending: 409 is the normal "not yet") and queues `conform` with `{ chain: true, lang }` (`lang` from `POST_TRANSCRIPT_LANG`, default `auto`) when neither the audio stage nor the transcript has run and no audio stage was ever queued for the session (a canceled one counts: a cancel stays a cancel). A project whose audio is done but whose transcript never started (a restart or a full disk at the hand-over) gets `transcribe` instead. `POST /project` and `GET /project` call it too (a `GET` of a project that does not exist yet makes it), so a preparation a restart cut off is picked up when the page asks. One call per session runs at a time. A failed stage is never restarted by itself. The page shows the stages and offers the retry; it no longer starts anything when it opens, and while the project does not exist yet it asks again every few seconds.

### P2. Three jobs: audio, transcript, picture

- `conform` is the audio stage: the FLAC of every microphone (and of a screen's sound), its peaks and levels, and the preview mix. When it ends, the server queues `proxies` (if any source has a picture) and, with `chain`, `transcribe` in the language of the request, unless a transcript exists.
- `transcribe` needs only the audio stage.
- `proxies` makes the 480p editing proxies. It runs in a background lane of its own: one at a time, beside the `POST_CONCURRENCY` jobs, at `POST_NICE` + 5, so it fills the CPUs the transcript leaves and never delays it. Its stage is `project.proxies`; a project without that field was prepared by the old conform, which made the proxies itself.
- The proxies are cheaper: 24 fps for cameras and the studio and 15 fps for a shared screen (stored in `video.fps`), scaled before the frame-rate conversion, x264 `veryfast` with `fastdecode` and CRF 26. Decoding the source is most of the time, so the preset matters little for speed: on 120 s of a camera `ultrafast` took 5.4 s for 17.0 MB, `veryfast` 6.0 s for 4.8 MB (the old `veryfast` CRF 23: 5.7 s, 6.6 MB). The smaller file is what three proxies streamed to the browser at once need.

### P3. Media hold the recording only; consumers place it

- A conformed FLAC holds exactly the source's samples (`timelineDurationMs`), drift corrected; `audio.startMs` is its offset. A proxy starts at the source's first whole frame; `video.startMs` is the project time of its time 0 (`proxyStartMs`).
- Peaks and levels stay on the whole project timeline from 0, placed to the sample as the padded pass placed them: the analysis puts whole level frames of silence in front, the sub-frame rest of the offset as real silence in the decode, and silence after the track to the project end. On the 12-minute proof cut the track that starts at 0 gives the same bytes (one level frame differs, the one at the track's last sample). The track that starts 3.7 s in has the same placement (the samples line up at lag 0). It is 3 dB quieter than before because its source is stereo: in the old graph the `adelay` of the padding changed ffmpeg's downmix to mono, so a stereo track that started late came out 3 dB louder than one that started at 0. Now every stereo source is downmixed the same way. Old projects keep their files.
- Consumers apply the offset: the preview mix and the export delay and pad each track in the filter graph (`timelineAudio`); a seeked export window opens the file at `window start − startMs` and reads silence for a window that misses the track; the transcript reads chunk PCM at `project time − startMs`; the short preview places a proxy like a late camera; the browser seeks a proxy to `(projectMs − startMs) / 1000` and hides it outside its span.
- `startMs` absent means a file of the old conform, padded to the timeline from 0. Every consumer reads that as before (`mediaStartMs` is 0), the mix signature of such a project is unchanged, and re-preparing an old project keeps its padded files when they still check out. No project is migrated.

### P4. All allowed CPUs for speech

`planAsr` takes every CPU the process may run on (`os.availableParallelism`, then the cgroup quota) instead of 75 %: one decoder per four CPUs, rounded, at most three, fewer when the memory has no room for another decoder's activations. The speakers' batches alternate in the queue, so two decoders work on two speakers at once (6 vCPU: 2 decoders × 3 threads).

### P5. The event loop stays free

The scene plan (`planScenes`) runs in a worker thread and is cached per project and inputs; its interjection and dwell passes are linear. The per-sample peaks and levels pass runs in a worker thread. JSON answers over 1 KB are gzipped. The live transcript is served from memory and only the words after `?since=N` are sent; within one run (`run` = the job id) the list only grows, and the page stops asking while its tab is hidden.

### P6. What the operator can see

One JSON log line per job start and end (`job_start`, `job_end` with the stage times), per API request that takes 1 s or more (`slow_request`), and per 10 s window in which the event loop stalled for 200 ms or more (`event_loop_lag`). The compose example sends the container log to journald so it outlives a recreate.

## Consequences

- The transcript of a long episode starts minutes after the session ends instead of after every video proxy, and nobody has to keep a page open.
- The proxies may arrive after the transcript; the editor and the player work without them, and the layout panel says the picture is still coming.
- A tool that read a conformed FLAC or a proxy as "starts at project time 0" must use `startMs` now; the code that does is listed in P3.

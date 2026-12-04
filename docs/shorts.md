# Shorts: rules propose, ffmpeg cuts a rough preview, the host approves, the model only on a priced click

The **Shorts** step of the project page turns a transcribed episode into short vertical videos. The rules propose two or three of
them as soon as the transcript exists; the language model is a separate, priced request. This page is the contract between the
pieces. Everything below is covered by tests with a local stand-in for the model; no test calls a paid API.

## Flow

```mermaid
flowchart LR
  T[Transcript job done] --> R[Rules: 2-3 proposals, no model]
  R --> F[(shorts-proposals.json)]
  F --> P[Proposal cards: the step opens with them]
  P -->|priced click, explicit| M[Model: JSON of shorts]
  M --> V[Validation against the transcript]
  V --> F2[(the model's list, kept beside the rules')]
  F --- F2
  P --> C[Rough cut: ffmpeg, small, no captions]
  C --> A[Approve]
  A --> X[Render: captions, format, loudness]
```

1. **No transcript yet.** The step shows why and offers **Create transcript** (the same preparation chain as the first step:
   the recordings, then the transcript, with the language choice and the progress). **Propose again** unlocks when it is done.
2. **Rules, automatically.** When the `transcribe` job succeeds, `ShortsProposals.refresh` (`src/server/post/shorts-proposals.ts`)
   runs `suggestClips` (no model, pure computation, about 0.1 s for an hour of speech), keeps the best three (two when the third
   scores below 0.6 times the first) and writes them to `shorts-proposals.json`. `GET /api/sessions/:sid/project/clips/proposals`
   returns them with the discarded ones left out and the price offer of the model (below); the step opens with the cards, no click.
   Stretches the episode edit removed are left out of the words the rules see.
3. **Staleness of the rules' list.** Both lists in the file carry a key `{transcript, edlRev}`: the first 16 hex digits of the SHA-1 of
   `transcript.json` and the revision of `edl.json`. A read finds the rules' key differing from the current one and recomputes the
   rules' list before answering, so a rules proposal is never shown for an older transcript or an older cut (the ids a host
   discarded are carried over: a rule proposal keeps its id while its words are the same). The page also asks again when the Shorts step is opened and when the transcript changes.
   **The model's list is never recomputed, replaced or removed by any of this** (see "The model's list" below).
4. **Discard** (`POST .../clips/proposals/discard {list: "rule" | "model", id}`; `list` defaults to `rule`) is stored in the `discarded` list of
   that list and survives a reload. **Propose again** (`POST .../clips/suggest` without `llm: true`) runs the rules again and shows the best
   of the rest: discarded ones are skipped. It does not touch the model's list and does not call the model.
5. **Model, only on a priced click.** `POST /api/sessions/:sid/project/clips/suggest` with `llm: true` starts a run on the server (`src/server/post/shorts-suggest.ts`, stored in `shorts-suggest.json` next to the project) and answers at once with `{ run }`; `GET` returns the newest run (`running`, `done`, or `failed` with `transcript_missing`, `interrupted` or `server_error`). Any other body (no `llm`, `false`, a string) never reaches the model. One run per project, checked in memory before the run file is written: two requests that arrive together get the same run. The run makes one request (`src/server/post/shorts-agent.ts`); the list it makes is stored as the model's list in `shorts-proposals.json` and replaces the model's earlier list, and only that one (the rules' list is not touched). The page says so before the click ("A new request replaces the model's list from ... "), next to the estimate.
   The model gets the transcript text and timings (speakers anonymised, flagged moments, the length), never audio or video.
   Stretches the episode edit removed are left out.
6. **Validation** (`validateShorts`, `src/shared/shorts.ts`): see the README section "The shorts agent". The length is measured after the episode edit's cuts. Anything invalid is dropped
   whole; if nothing is left, the rules' list stays and the reason is in `llmFailure`.
7. **Preview in the browser** (no server work, `src/web/views/stage.ts`, `short-preview.ts`, `caption-overlay.ts`): the right column of the Shorts step
   always shows the open short in 9:16 and its play button plays the segments in order on the page's player (after the episode's cuts; a jump to the next segment at the end of one,
   stop at the end of the last) inside the 9:16 layout preview. Over the picture the overlay draws the caption events that
   `layoutCaptions(wordsOnSegments(...))` gives, at the boxes `captionPlacements` (the placement code behind `captionBoxes`) gives, with the
   style chosen for the short (the default `clean` for a proposal) and, for the first two seconds, the hook card (the short's hook text, laid out by `hookCardLayout` as in the render).
   For a saved short it also draws the effects the person chose, as the browser can ("Preview and render" below).
   It needs the editing copies and the transcript. It differs from the render by the browser's font rendering (no libass), the
   480p pictures, the audio without loudness normalisation and fades, and a jump between segments that can overshoot by one frame.
   **Rough cut** (`short-preview` job; the page no longer offers it, the always-on preview replaced it, `src/server/post/short-preview.ts`): ffmpeg joins the segments in the short's order
   from the editing copies (480p pictures and the mixed audio) into one 540x960 H.264/AAC file (`previews/<id>.mp4`, `.m4a` for an
   audio-only project). No captions, no loudness pass, no export record. The cut follows the episode edit and the scene layout.
   The editing copies are deleted after an export of the whole episode under the default retention (`keep-exports`), and the rough cuts
   with them, unless the episode has shorts in work (a saved `clips.json`); the render of a short never deletes them
   (`src/server/post/retention.ts`). **Prepare again** on the details step, or "Przygotuj podgląd" in the Shorts step, brings them back.
8. **Approve** saves a clip project (`clips.json`): `{ id, parentSid, s, e, preset, name, hook, style?, segments? }`. `s`/`e` are where the
   short lies in the recording; `segments` (two or more, in playing order) is present only for a compilation. `hook` and `style` are
   the choices of the short, below ("Stored with a short").
9. **Render** is the existing `render` job with `params.segments` (or `params.range` for a single moment) plus the caption style and the
   vertical preset. Captions and the sidecar `.srt`/`.vtt` follow the short's own timeline.

## The page (Shorts step v2)

Three columns: the transcript, the board (card rail on the left, one open short on the right) and the preview. Files: `src/web/views/clips-panel.ts` (board),
`short-preview.ts` and `stage.ts` (preview column), `transcript-panel.ts` (range of the open short), `jobs-chip.ts` and `src/web/lib/jobs-stream.ts` (progress),
`src/web/lib/shorts-model.ts` and `shorts-time.ts` (the pure parts), the contract between the columns in `src/web/lib/shorts-open.ts`.

- **State of a short** (`shortView`): "Ready" only when the newest finished render job has an export record with `exists: true`; a finished render whose
  file is gone is "File removed" (button "Render again"). A queued or running job wins; a cancelled one is ignored. The finished file plays from
  `api.mediaUrl(record.file)` in the preview column, with **Download MP4** (a real `<a download>`; there is no share or public link) and the caption sidecar when the render burned captions in.
- **Changed since the render**: `renderParamsOf` builds the params of the `render` job (captions `{style, position?, highlight?}`, `effects` with `hookMs`, `audioFade`, `accent`, `endCard.line`, range or segments);
  the click and the test use the same function, and every param the page sends is compared with the same param of the job's `params`. A current file says "The file is up to date." and has no render button.
- **Time**: before the click `estimateRenderMs(input, settings.renderCalibration ?? 1)` rounded by `roundEstimate`; during the render the server's `job.timing` rounded by `roundEta`
  ("about 0:15 left", "a few seconds left", "starts in about 0:40"); the encode fraction 0.10..0.98 is shown as 0..100 %. "Prepare preview · about 1:30" uses `estimateConformMs`.
- **Several shorts**: "Render approved (N)" queues one job per approved short without a file or with changes after the render; the message gives the sum of the estimates.
  "Delete short" has no confirmation and a toast "Undo" for 10 s.
- **Range of a short** is edited in the transcript: click a word, then "Start here" or "End here" (`RangeTarget.setEdge`).
- **Progress**: `GET <project>/events` (server-sent events, the media token in the query) carries `{ jobs: JobRecord[] }`; `openJobsStream` falls back to polling every 1.5 s when `EventSource` is missing or errors.

## `shorts-proposals.json`

```json
{"schemaVersion":2,
 "rules":{"key":{"transcript":"9f2c0a41be77d1c3","edlRev":4},"createdAtMs":1796070000000,"runId":null,"proposals":[],"discarded":["clip-181440-213000"]},
 "model":{"key":{"transcript":"9f2c0a41be77d1c3","edlRev":2},"createdAtMs":1796060000000,"runId":"3f9a1c","proposals":[],"discarded":[]}}
```

`rules` is the rules' list (the transcript job's, or the "propose again" run's: `runId`); `model` is the list a priced click made, or
`null`. `proposals` are `ClipSuggestion`s; edits of a card's points (word by word) are not stored: they live on the page until the
shorts are approved. A file of the first schema (one list with `source: "rule" | "agent"`) is read as the list it was and written back in this shape.

## The model's list

A list the model made is paid for, so it is never thrown away by anything but the next priced click, and it is never shown as if it were
current when it is not.

- **Stored beside, not instead.** `ShortsProposals.storeModel` writes `model` and leaves `rules`; a rules run (`refresh`) writes `rules` and
  leaves `model`. A failed model run (no usable answer) stores nothing: the earlier model list stays. The page shows two groups: the rules'
  proposals, and "From the language model" under it.
- **After a reload, an edit of the episode and "Propose again"** the list is read from the file as it was made. `GET .../clips/proposals`
  returns it as `modelList` with `staleness`: `edited` (the file's `edlRev` is not the current one), `transcriptChanged` (the transcript hash
  differs) and `outdated`, the proposals an excerpt of which crosses a range the episode edit removes now (`outdatedProposals`; with a
  changed transcript every proposal, because the words cannot be checked). The step says so in words ("The episode was edited after this list was
  made. N of its proposals now cross a cut ... The model was not asked again.") and marks each such proposal; it does not drop them. A proposal
  that crosses a cut still previews and renders: the render plays it without the removed stretch (`segmentsAfterEdl`).
- **Discards** of model proposals are stored in the model list's own `discarded` and survive a reload and "propose again".
- **Replacement.** A new priced click replaces the list, including its discards. The page says so before the click, from `model.replaces`
  (`{createdAtMs, count}`) of the same response, next to the estimate.
- **Never without a click.** Nothing in this path calls the model: the counting stand-in in `tests/unit/post-shorts-proposals.test.ts` sees 0 requests for open,
  reload, edit, "propose again" and the transcript hook, and one per priced click.

## The model's JSON

```json
{"shorts":[{"title":"…","hook":"…","reason":"…","score":8,"segments":[{"startMs":181440,"endMs":193840},{"startMs":15240,"endMs":19080}]}]}
```

The system prompt and the budget rules are in `src/shared/shorts.ts`. A bare list is accepted too. `title` is required (at most 70
characters), `hook` (120) and `reason` (200) are optional, `score` is 0 to 10 (5 when missing).

## Effects

The `render` job takes an `effects` parameter (`src/shared/effects.ts`, validated by the API; absent means none, so the old renders are
unchanged). Everything is ffmpeg and libass in the existing render, no new dependency. A video preset only.

| # | Effect | Parameter | How |
| --- | --- | --- | --- |
| E1 | Caption preset `pop` | `captions: {style: "pop"}` | A caption style (`CAPTION_STYLES`): the spoken word is coloured and scaled to 118 % in 70 ms and back in 130 ms, an ASS `\t` on `\fscx`/`\fscy`. |
| E2 | Hook card | `hook: "text"` | An opaque box at the top of the safe area over the first `effects.hookMs` (2, 3 or 4 s; 2 s by default), slid in from the left with `\move` and faded out, in the same ASS file as the captions (`hookCardLayout`, `toAss`). Long text is cut at 90 characters and wrapped to three lines. Without captions the file holds the card alone. |
| E3 | Join transitions | `transitions: "cut" \| "crossfade" \| "slide"` | Hard cut is the default. `crossfade` overlaps each join by 0.3 s (`xfade=fade`; the sound is faded and delayed per excerpt and mixed, because `acrossfade` after an `asplit` deadlocked the ffmpeg 6.1 of Ubuntu 24.04 in CI), `slide` by 0.25 s rounded to frames, 8 frames at 30 fps (`xfade=slideleft`). The overlap is at most a third of the shortest excerpt, and no overlap for a single stretch. `xfade` runs over the overlap only: each excerpt is split into a head, a body and a tail, the tail of one excerpt and the head of the next go through `xfade` alone (`offset=0`), and the bodies and the crossed overlaps are concatenated (`overlapJoins`, `render-effects.ts`). The program is shorter by the overlap of every join; the audio and the picture are shortened by the same number of frames, and `wordsOnSegments(words, segments, overlapMs)` puts the captions on the shortened timeline. |
| E4 | Push-in | `pushIn: true` | `scale` with `eval=frame` from 1.00 to 1.06 over each excerpt and `crop` back to the canvas, centred. |
| E5 | Progress bar | `progressBar: true` | A bar at the bottom edge, 10 px at 1080, white or the short's `effects.accent` colour, that grows with `overlay x='-w+w*t/D'` (`drawbox` cannot take time in its width). |
| E6 | End card | `endCard: {title, line}` | 1.5 s card (title and a line on a plain background, drawtext, Noto Sans) appended after the last frame, with 1.5 s of silence. Appended, not overlaid: an overlay would hide the last 1.5 s of the short. |
| E7 | Sound fade | `audioFade: true` | The sound fades in over 0.25 s at the start of the program and out over 0.25 s at its end, after the joins and before the loudness pass (`audioProgramGraph`, `programFadeMs`). |
| E8 | Caption overrides | `captions: {style, position?, highlight?}` | `position` (`top`, `center`, `bottom`) and `highlight` (`#RRGGBB`) replace those of the caption style (`withCaptionOverrides`, `src/shared/captions.ts`) before the captions are laid out and written. |

Decisions: the transitions and the push-in work on **excerpts**, not on the pieces an episode edit makes of them (`excerptPieces`,
`src/shared/segments.ts`). A cut of the episode inside one excerpt is a plain cut: no transition, and the push-in runs on across it
instead of restarting. For two excerpts, the first split by an edit, the render has exactly one transition, at the join, and the file is
the sum of the kept parts minus that one overlap (`tests/unit/post-shorts-effects.test.ts`). The audio joins the pieces of one
excerpt first, then overlaps the excerpts (`audioProgramGraph`'s `sizes`), and `wordsOnSegments(..., overlapMs, sizes)` overlaps only
those joins. The optional punch-in on the hook sentence is not built. The end card takes its two lines from the page (the
short's name and a fixed line in the page's language); a project-level brand setting is not built. The panel's defaults add only the hook card;
the choices are stored with the short and the preview in the browser draws them ("Preview and render").

**Measured** (`tests/unit/post-shorts-effects.test.ts`, printed as `effects bench:`, shared 4-core node under load, synthetic 1280x720
recording; the numbers vary with the load of the shared node, so a range of runs is given):

| Render | File | Wall time |
| --- | --- | --- |
| hard cut, 3 excerpts, 1920x1080 | 9.0 s | 6.8 to 9.2 s |
| crossfade at the joins, same | 8.4 s | 6.1 to 8.9 s |
| slide at the joins, same | 8.5 s | 7.7 to 9.0 s |
| every effect, vertical 1080x1920, 3 excerpts, pop captions | 9.9 s | 10.9 to 12.2 s |
| every effect, vertical 1080x1920, 30 s short (3 x 10 s) | 30.9 s | 16.6 s |

A/V sync is the difference between where the barcode puts the picture of a tone and where the tone
is heard, within one frame (33.3 ms) for a hard cut, a crossfade and a slide (measured: 7.6, 13.0 and 15.6 ms for the three tones of a hard cut and of a crossfade, 7.6, 13.0 and -17.7 ms for a slide). The test asserts the length (the sum of the excerpts less
the overlaps, plus the end card) to within one frame and the caption boxes and the hook card inside the 9:16 safe area.

## Stored with a short

Everything the person chooses for a saved short is stored with it in `clips.json` (`ClipProject`, `src/shared/clips.ts`), on the server,
so it survives a reload and a second browser, and is what both the preview and the render use. Other server code (the studio render of
shorts) reads exactly these fields; read them through the helpers of `src/shared/effects.ts`, which fill the defaults:

| Field | Type | Meaning | Default when absent |
| --- | --- | --- | --- |
| `hook` | string, at most 70 characters (`HOOK_TEXT_MAX`) | The hook text: filled from the proposal's hook (the title when it has none) when the short is approved, editable. An empty string is a choice: no hook card. | The short's `name` (a short saved before the field was editable): `hookTextOf` |
| `style.hookCard` | boolean | The hook card over the first 2 s; with it on, an empty `hook` still means no card | `true` |
| `style.captions` | caption preset id or `"off"` or `null` | The caption preset (`pop`, `clean`, ...) | `null`: `clean` when the project has a transcript, otherwise `off` |
| `style.transitions` | `"cut" \| "crossfade" \| "slide"` | The join between excerpts (only a compilation has joins) | `"cut"` |
| `style.pushIn` | boolean | Slow push-in on each excerpt | `false` |
| `style.progressBar` | boolean | Progress bar | `false` |
| `style.endCard` | boolean | The 1.5 s end card (title and a fixed line in the language of the page that orders the render) | `false` |

`style` is absent while every choice is the default (the API does not store a style equal to the defaults). `effectsOfShort(clip, endLine)`
turns a stored short into the `ShortEffects` the render takes (`hook` is `null` for an empty text or a switched-off card). The save is
`PUT .../clips` on the revision the page knows; the API refuses a hook over 70 characters and a style with an unknown key, an unknown
transition or an unknown caption preset (400 `invalid_field`).

**The limit of the hook text.** The hook card is a box inside the safe area of 9:16 (864 px of 1080 at the top left, 54 px type, at most three
lines). 70 characters of ordinary prose fill two or three lines; the card itself cuts at 90 characters and three lines, so a text of 70 never gets an
ellipsis (`tests/unit/post-shorts-style.test.ts` lays out prose, Polish and an all-capitals text at the limit). The field has `maxlength` 70 and a counter.

## Where the render reads its inputs

A short is a few seconds of a long episode, so the render opens each input at the place of the short instead of decoding the episode from its
start (`src/server/post/render-windows.ts`). Every camera and every conformed audio track gets `-ss <t>` before its `-i` (and `-t` to end
the read after the window); a camera also gets `-noaccurate_seek`, so the frames from the key frame on come through with timestamps before
zero and `fps=...:start_time=0` holds the first slot with the last frame before it, exactly as a full read would. The window starts on a
whole frame, so the output frame grid stays the grid of the episode. The source time of a frame at project time `p` is `(p - offsetMs) * rate`
(`sourceSeek`); everything that is written on the project timeline (the `trim` frames, `atrim`, the conform retiming through
`videoTimelineFilter`'s `seek` argument, `tpad`) is shifted by the window start. The decisions about the episode stay on the project time:
the fades at the ends of the pieces (`range.s > 0`, `range.e < totalMs`) and the scenes. The captions, the hook and the sidecars are on the
program timeline and do not depend on the windows.

A compilation gets a window per jump (`planWindows`): pieces that follow each other in time with a gap of at most 10 s share one. Each window opens each used camera and track
once. At most 8 video decoders (windows times cameras) and 6 windows are open at once: over that the neighbours with the smallest gap are merged.

Not seeked, and the same graph as before: a short that starts before 5 s (and so every export of the whole episode), the cameras that a scene
shows in the studio look (their studio segments lie over the whole camera timeline), the audio of a render with the cleanup (its extra files are
derived from the full tracks), and the thumbnail, the rough cut and the studio render, which do not pass windows. The loudness pass uses the same inputs and graph, so it is faster and measures the same value.

## Preview and render

The 9:16 preview in the browser (no server render) draws the effects a short has chosen. It approximates the render; the step says so in one
line (the hint in the Effects fold) and this is the list of the differences:

| Effect | In the preview | In the render |
| --- | --- | --- |
| Pop captions | The word spoken now is coloured and held at 118 % for as long as it is spoken | The word is coloured and bumps to 118 % in 70 ms, back in 130 ms |
| Hook card | The same lines and box (`hookCardLayout`), shown for 2 s, without the slide-in and the fade | Slides in from the left in 250 ms, fades out |
| Push-in | The picture grows from 1.00 to 1.06 over each excerpt, restarting at the join between excerpts only; the captions do not scale | The same, by `scale` and `crop` before the captions are burned in |
| Progress bar | A white bar, 10 px at 1080, filling over the short's own length | The same, over the program (the joins overlap, so the program is shorter by the overlaps) |
| Crossfade at a join | A dip to dark of 0.3 s centred on the join, between excerpts only | `xfade=fade`: both excerpts visible for 0.3 s |
| Slide at a join | A dark seam crossing the frame right to left in 0.25 s, between excerpts only | `xfade=slideleft`: the next excerpt pushes the last out |
| End card | A still card with the title (cut at 48 characters, as the file does) and the line for 1.5 s after the last excerpt, the sound stopped; wrapped, not shrunk to one line | Drawn with drawtext on a plain background, 1.5 s of silence |
| Sound | The page's player on the mix: no loudness normalisation, no fades, no overlap at joins | Normalised, faded, overlapping at transitions |
| Length | The sum of the excerpts: the joins do not overlap, so the time axis is longer by the overlaps | Shorter by the overlap of every join between excerpts |

## Time of a render, the queue and the stream of jobs (v2)

- **Estimate.** `estimateRenderMs` (`src/shared/render-estimate.ts`) gives the expected wall time of a render from the length of the program and the effects:
  3 s fixed, plus about 0.6 s per second of short, a quarter more for the push-in, half again for joins that overlap excerpts (measured with the
  recordings read from the place of the short). The API stores it on the job (`estimateMs`, `estimateJobMs` in `src/server/post/job-estimate.ts`)
  when the render is queued. The server multiplies it by `Calibration` (`calibration.ts`): the median ratio of measured to estimated time of its last
  15 renders, 1 until there are 3. The page reads the factor from `settings.renderCalibration` and shows "ok. 0:25" before a click.
- **Time left.** Every job in `GET .../jobs`, `GET .../project` and the event stream carries `timing` (`JobTiming`): `remainingMs` (a render in its
  encode stage is judged by the speed of the encode so far, anything else by its progress, before that by the estimate), `startsInMs` for a waiting job
  (what runs plus the estimates of what is ahead; null when a take holds the job or something ahead has no estimate) and `queueAhead`.
  The page rounds with `roundEta` (5 s steps, "a few seconds" under 8 s).
- **Order.** `queueOrder` (`jobs.ts`): what a person waits for in the Shorts step (render, rough cut, editing copies) goes before the transcript of
  another episode, before thumbnails; a waiting job moves up a step every 2 minutes, so nothing waits for ever.
- **Stream.** `GET .../project/events` is a Server-Sent Events stream of `{ jobs }` (the same objects as the job list): at once, on every change (at
  most twice a second while a job reports progress) and every second while one runs. The page opens it with the media token of the project
  (`?token=`, as it does for media files; the token is good for this read-only stream, media and the transcript, nothing else). It sends
  `X-Accel-Buffering: no`; an nginx in front must not buffer `/events`. Without a working stream the page polls the job list as before.
- **Telemetry.** With PostHog on, a finished job sends `job_done` (kind, wall time, wait, time per stage, threads, load, and for a render the length of
  the program, the excerpts, the preset and the effects as fixed words) and a failed one `job_failed` (kind, stage, reason word, time); never text or
  names of the recording (`src/server/post/job-telemetry.ts`).
- **Files of a finished short.** `GET .../exports` says per record whether its file `exists`; a short is "done" for the page only with a file. The
  editing copies stay after the render of a short and while the episode has a saved short (`retention.ts`), and the media files with a versioned
  address (`?v=`, `exports/<job id>/`) are served `immutable`.

## Hand-off to a caption and visual stage

The hand-off is the approved clip project (with its stored `hook` and `style`, above) plus the `render` job parameters above: an ordered list of segments on the project timeline,
a title and a hook. Anything that polishes a short (animated captions, transitions, overlays) can take that list and the transcript and
render on its own; the words of a short on its own timeline are `wordsOnSegments` (`src/shared/segments.ts`).

The full edit below is the stage that takes this hand-off and polishes a short with Remotion; the `render` job with burned-in captions stays
the default render and needs nothing of it.

## The full edit (studio render)

The full edit of an approved short is made with Remotion: word-by-word captions, a hook card, transitions at the joins, a slow push-in, a
progress bar and an end card with a 3D card. Daniel's decision (case S-0866, "Dodaj Remotion i kartę 3D"): this is how the full edit is made;
the ffmpeg render above stays and keeps working without any of it.

**It is off.** Without `STUDIO_RENDER_COMMAND` the server offers nothing: no button, no job kind (`POST .../jobs` answers `409 studio_render_off`),
`settings.studioRender` is `false` in the project state, and no page text mentions it. **Production use waits for two decisions that are not
made here:** the Remotion licence (free for organisations of up to three people and for evaluation; a company licence otherwise, see
`docs/syncrecord-short-licences.md` in the SyncHQStudio repository) and a deployment of the worker (a separate container next to the
collector, a root step). No licence key is created, set or bought by any code here. This package does not depend on Remotion: it writes a
file and runs a command.

### What a person gets

In the approved list of the Shorts step, a short of a project with a picture gets **Full edit (3D card)** beside the render, one line that says what it
is and that it takes several minutes, and a switch for the 3D end card (on by default). The job shows its progress and stage (checking the renderer,
making the picture and sound, rendering), can be canceled, and ends as a file in the exports list (`Short, full edit (3D card)`, with a download link in the
short's row) or as a failure with a sentence for its reason class and a **Try again** button. An audio-only project gets no offer: the composition needs a
picture.

### The job

Kind `short-studio-render`, params `{clip: <approved short's id>, card3d?: boolean}`; anything else is a `400`. It is a heavy kind: it runs
in the existing queue one at a time with the other heavy jobs (`POST_CONCURRENCY`), is held while a take runs (`POST_HOLD_DURING_TAKE`), shows
progress and has the same restart rules (a collector that dies mid-job requeues it, three attempts). A failure carries `reason`, a stable word
(`JobRecord.reason`), next to the message; a retry is a new job.

| Step | What happens |
| --- | --- |
| 1 check | `<command> check` (30 s limit). A command that is not found, or a `check` that fails, is `worker_absent` and nothing else is spent. |
| 2 segments | The short's excerpts (a single moment is one), the episode edit's cuts taken out so that a segment never crosses a removed range (a cut inside an excerpt makes two segments, in order), on the 30 fps grid of the composition whatever the project's frame rate. At most six segments (`too_many_segments`). |
| 3 media | One loudness measurement over the whole short's audio program, then one file per segment: `<job>/media/segment-N.mp4` (the hand-off names it `segment-N.mp4`, relative to the media directory), 1080x1920, 30 fps, H.264 CRF 14 and AAC 256 kb/s, made by SyncRecord's own code (the layout engine for the 9:16 picture, the audio program with its fades and the loudness gain of the whole short, so the excerpts keep their level relative to each other), no captions, no effects, the AAC priming taken out as in the export. The recordings and the project's files are only read. |
| 4 hand-off | `<job>/handoff.json` (below). |
| 5 worker | `<command> run <job directory>`. Output limit `STUDIO_RENDER_TIMEOUT_MIN` (default 30): past it the process group is stopped, `timeout`. |
| 6 result | `<job>/out/short.mp4` must exist and be a 1080x1920 video; it moves to `exports/<job id>/export-studio-short-<clip id>.mp4` and an export record (`preset: "studio-short"`, `clip`) is written. The job directory (the media are big) is removed whatever the outcome. |

Progress: 0 to 30 % the check, the loudness and the media; 30 to 97 % the worker's own `progress`; the rest the result.

### The worker protocol

The collector never imports the renderer. `STUDIO_RENDER_COMMAND` is an argv (split on spaces, no shell: for anything with spaces or quotes
use a wrapper script); the collector appends `check`, or `run <job directory>`.

| | |
| --- | --- |
| `check` | exit 0: this worker can render. Anything else (or a command that cannot start): the worker is absent for this job. |
| `run <dir>` | reads `<dir>/handoff.json` and `<dir>/media/*`, writes `<dir>/out/short.mp4`. stdout is for the protocol: one JSON object per line, `{"progress": 0..1, "stage": "..."}` (other lines are ignored). stderr is for people; its last lines go into the job's message. |
| exit codes | `0` written; `2` the hand-off or media is invalid (`invalid_handoff`); `1` the render failed (`render_failed`); `75` another render runs on that worker (`worker_busy`); `126`/`127` or not startable (`worker_absent`). Killed by a signal: `worker_died` (SIGKILL: usually the memory cap). Exit 0 with no or a wrong file: `no_output`. |
| the command | must run the worker itself: a launcher in between (the `tsx` command, a shell without `exec`) turns a killed worker into an ordinary exit code, so the job reads `render_failed` instead of `worker_died`. `node --require <tsx/cjs> worker.ts` is the reference form. |
| cancel, kill | The collector sends SIGTERM to the worker's process group, SIGKILL after 3 s, and sweeps the group once the worker has exited. The headless browser runs in a group of its own, so the reference worker takes its own browsers away on SIGTERM and, when it was killed (SIGKILL), through a small watchdog process that it starts for each render; a worker of another make has to do the same, or a killed render leaves a browser holding gigabytes. |

Reason classes of a failed job: `worker_absent`, `worker_busy`, `worker_died`, `timeout`, `invalid_handoff`, `render_failed`, `no_output`,
`media_failed`, `too_many_segments`, `everything_removed`, `clip_not_found`, `no_picture`, `no_audio`, `not_configured`. The page has a sentence for each, in both
languages, and shows the raw message under **Details**.

The job directory is `<project>/studio/<job id>`; the same directory can be on a volume shared with a container (a later deployment runs the worker
image with that directory mounted, with a memory cap of 4 GiB), because the protocol is files and exit codes. The reference worker is in the
SyncHQStudio repository, `src/scripts/syncrecord-short/worker.ts` (its README, "Worker").

### The hand-off, version 1

```json
{"version":1,"fps":30,"title":"Two people, three excerpts","hook":"The second excerpt comes with a cut",
 "segments":[{"media":"segment-1.mp4","s":6000,"e":9000,"mediaOffsetMs":-6000,"focusX":0.5}],
 "words":[{"t":"Montaż","s":6400,"e":6800,"pid":"p1-anna","src":"p1-anna-audio"}],
 "captionStyle":"pop","transition":{"kind":"whip","durationMs":250},
 "effects":{"hookCard":true,"pushIn":true,"progressBar":true,"endCard":true},"card3d":true,
 "brand":{"name":"SyncRecord","callToAction":"","accent":"#F4B860","background":"#0D0D10"}}
```

The contract is the composition's (`src/compositions/SyncRecordShort/README.md` in the SyncHQStudio repository); this side writes it in
`src/server/post/studio-handoff.ts`. Times are ms on the project timeline; each media file starts at its segment's in point, so `mediaOffsetMs` is minus it.
`words` holds only the words whose middle lies inside a segment (the rule of `wordsOnSegments`); with the captions off on the short it is empty and none are drawn.

| Field | Where it comes from |
| --- | --- |
| `title`, `hook` | the approved short's name; the stored hook text (`hookTextOf`: the short's name when none was stored, empty = no hook card, at most 70 characters) |
| `captionStyle`, `words` | the stored caption preset of the short (`style.captions`), mapped: `karaoke-pop` to `karaoke`; `clean`, `bold-box`, `minimal`, `pop`, unset and anything unknown to `pop`. The composition has these two styles and its own line breaks and fonts. `off`: `words` is empty and no caption is drawn |
| `transition` | the stored join (`style.transitions`, default `cut`): `cut` to `cut`, `crossfade` to `crossfade` (300 ms), `slide` to `whip` (250 ms), the ffmpeg render's nominal lengths |
| `effects` | the stored switches (`style.hookCard`, `pushIn`, `progressBar`); the hook card is off too when the hook text is empty. The end card carries the 3D card, so it is on whenever the 3D card is (the default); with the 3D card off, the stored `endCard` decides |
| `card3d` | `true` unless the request says `false` |
| `brand` | server settings with defaults: `STUDIO_BRAND_NAME` (`SyncRecord`), `STUDIO_BRAND_CALL_TO_ACTION` (empty), `STUDIO_BRAND_ACCENT` (`#F4B860`), `STUDIO_BRAND_BACKGROUND` (`#0D0D10`) |

The stored choices are `ClipProject.style` (`src/shared/effects.ts`, `ShortStyle`), written by the Shorts step (see "Stored with a short"); a style that does not parse is ignored.
The full edit uses the short's own choices (the same Effects fold as the simple render), with the defaults of the Shorts step where none are stored: a short left at
those defaults gets the hook card, the pop captions, cuts at the joins and the 3D end card; push-in, progress bar and a transition come when they are ticked.

### Resource budget

Measured by the studio repository on four contended cores with software GL: a 30 s short took about 150 to 190 s and 2.6 to 4.4 GiB at the peak, depending
on the number of browser tabs (`SYNCRECORD_RENDER_CONCURRENCY`, default 1, at most 2 for a 4 GiB cap). SyncRecord's own part (the media) is an ffmpeg
run per segment at about the cost of an export of the same length. The measurements of this integration are in the report of case S-0866 and in the
README, "The full edit with the real renderer".

## Cost and consent

Daniel's decision (case S-0866, "rules by themselves, the model on a click"): the proposals the step opens with are made by the rules
and never call a model. The model is reached only by the control "Ask the model for other proposals", one request per click; it is
off by default also where a model is configured (there is no checkbox to leave ticked). Opening the step, a refresh, **Propose again**,
the transcript job and the retry of a failed run make no request (tests with a counting stand-in server pin this).

The same holds for the whole editor, not only for shorts. The language model is used only when a request asks for it with `llm: true`
in the body of a POST; a GET never calls it, and a request without the field, with `false` or with anything else gets the rules. The page
sends `llm: true` only from a control whose label names the language model, one per use, off until pressed: the chapter titles ("Title the
chapters with the language model", `POST /chapters`), the title and description draft ("Write the title and description with the language
model", `POST /publish/draft`), the headline ideas of the thumbnail ("Ask the language model for headline ideas", `POST /thumbnail/hooks`), the scene plan
("Choose the layouts with the language model", `POST /scenes/suggest`) and the shorts above. Each click is one request for one thing, and the
text next to the control says what is sent and that one click is one request. Where no model is configured the controls are disabled with the
reason. Opening the project or a step, the frame job, picking one or more frames and a reload make no request
(`tests/unit/post-model-on-click.test.ts` counts the stand-in's requests; `tests/e2e/model-on-click.spec.ts` does it through the page).

**The estimate shown before the click** is computed by the server (`estimateRun`, `src/shared/shorts-proposals.ts`) for the run as it
would be sent now: the prompt is built exactly as the run builds it (system text plus transcript lines, after the episode edit), its
characters are divided by 3 (the same characters-per-token the prompt budget assumes) for the input tokens, and the output is
taken at 2 500 tokens for the typical figure and at the answer budget (12 000 tokens, plus 4 096 of thinking headroom for `anthropic`)
for the ceiling. The sum is input tokens times the input price plus output tokens times the output price. The page labels it an estimate,
not a bill.

**The price.** `LLM_PRICE_INPUT_USD_PER_MTOK` and `LLM_PRICE_OUTPUT_USD_PER_MTOK` set it. Without them the code knows one model:
`claude-opus-5-5` at 5 USD in and 25 USD out per million tokens. That is an assumption, not a price list read from the provider
(the model id itself is unconfirmed, see README); it gives about 0.17 USD typical and 0.51 USD at the ceiling for a transcript of
21 000 input tokens. The older figure of this page (0.34 USD ceiling, 0.10 to 0.13 USD typical) was never derived, and the two do not agree:
trust the configured price. A model that is not known and has no price set shows its input tokens and no sum; a model on this machine
(not `anthropic`, a loopback or Docker host address) says it has no per-call price. Where no model is configured the control is disabled
with the reason. Where the model is remote, the page says the transcript text (no audio, no video) is sent to it.

The same estimate stands under the four other buttons that can reach the model (chapter titles, the title and description draft, headline ideas, the scene plan): the server builds the
prompt of that place as it would send it now, divides its characters by 3 for the input tokens, takes the answer budget of that prompt (plus the thinking headroom for `anthropic`) for the ceiling and the
typical figure, and uses the same price (`modelPrice` in `src/server/post/model-offer.ts`, which the shorts control uses too). What those four answered is kept with the project (`model-results.json`): see
"What the model made is kept" in the README.

The model id `claude-opus-5-5` is from the release notes and has not been confirmed by a real request.

## Rule signals

The rules that propose shorts without a click (`suggestClips`, `src/shared/clips.ts`) score every window of whole sentences of 20 to 90 s.
The base score is the five measures of the first version (a question answered by someone else, energy, pace, completeness, length near 45 s),
plus the flagged-moment bonus. S2 of case S-0866 adds six signals, in `src/shared/clip-signals.ts` (the arithmetic) and `src/shared/lexicon.ts`
(the English and Polish word lists), and one pass over the picks. No signal is a gate: each one adds or takes off a few hundredths and never removes a window.

| Signal | Kind | Weight (constant) | What it measures | Reason key |
| --- | --- | --- | --- | --- |
| Hook | bonus | 0.12 (`HOOK_WEIGHT`) | The first sentence of the window opens with a number or a percentage, a superlative, a negation or contrast ("nobody", "nikt", "nigdy", "wbrew", "most people think", "the truth is"), a direct address ("you", "ty", "posłuchaj"), or a story opener ("I remember", "kiedyś", "pamiętam"). Only the first 14 words are read. One kind earns half, two or more the full weight. | `hook` |
| Topic centrality | bonus | 0.10 (`CENTRALITY_WEIGHT`) | The share of the window's content terms that are among the episode's 12 top keywords (`topKeywords`), against the episode average. At 2.5 times the average the full weight; at the average or below nothing. | `central-topic` |
| Reaction peak | bonus | 0.05 (`REACTION_WEIGHT`) | A stretch of 0.2 to 3 s inside the window in which a speaker's track is the loudest, as loud as that speaker's own speech (within 6 dB of the median of their sentences) and carries no word of theirs: a laugh or an exclamation of the listener. Needs the level tracks of at least two speakers. Two peaks earn the full weight. | `reaction-peak` |
| Intro and outro | penalty | 0.15 (`EDGE_WEIGHT`) | The share of the window that lies in the first or the last 3 minutes. Episodes shorter than 10 minutes have no such zones. | `intro-outro` |
| Greeting and housekeeping | penalty | 0.12 (`HOUSEKEEPING_WEIGHT`) | Sentences with "welcome", "subscribe", "thanks for watching", "cześć", "witamy", "zasubskrybuj", a sponsor read and the like. Two sentences cost the full weight. | `housekeeping` |
| Self-containedness | penalty | 0.06 (`VAGUE_WEIGHT`) | The first sentence has a pronoun or a demonstrative among its first 3 words ("that", "she", "on", "to"). A question is exempt. "To jest ..." and "This is ..." are false positives, hence the small weight. | `vague-start` |
| Topic diversity | pick pass | ratio 0.6 (`AUTO_WEAK_RATIO` of `shorts-proposals.ts`) | The topics come from `segmentTopics`. At each step of the greedy pick, a window of a topic nobody was picked from yet is taken before the best window when its score is within 0.6 of the best. A second pick about a topic is therefore returned only when no other topic has a candidate that close. The scores of the picks never rise along the pick order, so `pickAutomatic`, which sorts by score, keeps the order. | `topic-repeat` (breakdown only) |

Only the bonuses and the reasons of the first version appear in the `reasons` list that the panel shows as "why". The penalties and the diversity
pass appear in the score breakdown (`suggestClips(input, { explain: true })` fills `signals` of each suggestion, which is never stored), and their
texts are in `REASON_TEXT` in both languages for any view that wants to show them. Options `weights` (a partial override) and `diversity: false`
exist for the tests and the bench.

**How the weights were chosen.** They are reasoned defaults, not fitted: each is a fraction of the 0 to 1 scale of the base score, ordered by how
much the signal is believed to matter (hook above centrality above reaction; the intro penalty and greeting penalty large enough to move a
window out of the first place when everything else is equal, the pronoun penalty small because the heuristic is crude). They were tuned only so
that the hand-built unit fixtures (`tests/unit/clip-signals.test.ts`) and the synthetic bench transcripts (`scripts/bench-clips.ts`) rank
sensibly: a weight set to 0 must change the ranking of the fixture built for it. During tuning a few list entries were removed because they fired
on ordinary prose of the older fixtures ("most", "only", "ever" as superlatives).

**What was not judged by a human.** No person has looked at the proposals of a real episode with these signals. The repository holds no recorded
transcript, so the bench runs on two synthetic episodes (English and Polish, 58 minutes) that were written to contain the things the signals
look for; a sensible ranking on them shows that the wiring works, not that the proposals are good. The word lists are short and
language-specific, the keyword count ignores meaning, a podcast whose best line is in the intro loses it, and a cough or a door on the other
track looks like a laugh. The quality of the ranking on real speech is unmeasured. The way to measure it is to run the same picker on real episodes
and have the host mark the proposals good or bad; until then the weights stay what they are here.

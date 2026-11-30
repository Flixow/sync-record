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
  V --> F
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
3. **Staleness.** The file carries a key `{transcript, edlRev}`: the first 16 hex digits of the SHA-1 of `transcript.json` and the
   revision of `edl.json`. A read finds the key differing from the current one and recomputes by the rules before answering, so
   a list made for an older transcript or an older cut is never shown as current (the ids a host discarded are carried over to the new list: a rule proposal keeps its id while its words are the same). The
   page also asks again when the Shorts step is opened and when the transcript changes.
4. **Discard** (`POST .../clips/proposals/discard {id}`) is stored in the file's `discarded` list and survives a reload. **Propose
   again** (`POST .../clips/suggest` without `llm: true`) runs the rules again and shows the best of the rest: discarded ones are skipped.
5. **Model, only on a priced click.** `POST /api/sessions/:sid/project/clips/suggest` with `llm: true` starts a run on the server (`src/server/post/shorts-suggest.ts`, stored in `shorts-suggest.json` next to the project) and answers at once with `{ run }`; `GET` returns the newest run (`running`, `done`, or `failed` with `transcript_missing`, `interrupted` or `server_error`). Any other body (no `llm`, `false`, a string) never reaches the model. One run per project, checked in memory before the run file is written: two requests that arrive together get the same run. The run makes one request (`src/server/post/shorts-agent.ts`); the proposals it makes replace the rules' list in `shorts-proposals.json` (`source: "agent"`) until the transcript or the edit changes, when the rules' list comes back. A failed run's retry button runs the rules again, never the model.
   The model gets the transcript text and timings (speakers anonymised, flagged moments, the length), never audio or video.
   Stretches the episode edit removed are left out.
6. **Validation** (`validateShorts`, `src/shared/shorts.ts`): see the README section "The shorts agent". The length is measured after the episode edit's cuts. Anything invalid is dropped
   whole; if nothing is left, the rules' list stays and the reason is in `llmFailure`.
7. **Preview in the browser** (no server work, `src/web/views/stage.ts`, `caption-overlay.ts`): the Preview in 9:16 button of a card or a
   saved short plays the segments in order on the page's player (after the episode's cuts; a jump to the next segment at the end of one,
   stop at the end of the last) inside the 9:16 layout preview. Over the picture the overlay draws the caption events that
   `layoutCaptions(wordsOnSegments(...))` gives, at the boxes `captionPlacements` (the placement code behind `captionBoxes`) gives, with the
   style chosen for the short (the default `clean` for a proposal) and, for the first two seconds, the hook card (the hook, or the title).
   It needs the editing copies and the transcript. It differs from the render by the browser's font rendering (no libass), the
   480p pictures, the audio without loudness normalisation and fades, and a jump between segments that can overshoot by one frame; it
   does not show render effects.
   **Rough cut** (`short-preview` job, `src/server/post/short-preview.ts`): ffmpeg joins the segments in the short's order
   from the editing copies (480p pictures and the mixed audio) into one 540x960 H.264/AAC file (`previews/<id>.mp4`, `.m4a` for an
   audio-only project). No captions, no loudness pass, no export record. The cut follows the episode edit and the scene layout.
   The editing copies are deleted after an export under the default retention (`keep-exports`), and the rough cuts with them;
   **Prepare again** on the details step brings them back.
8. **Approve** saves a clip project (`clips.json`): `{ id, parentSid, s, e, preset, name, hook?, segments? }`. `s`/`e` are where the
   short lies in the recording; `segments` (two or more, in playing order) is present only for a compilation.
9. **Render** is the existing `render` job with `params.segments` (or `params.range` for a single moment) plus the caption style and the
   vertical preset. Captions and the sidecar `.srt`/`.vtt` follow the short's own timeline.

## `shorts-proposals.json`

```json
{"schemaVersion":1,"key":{"transcript":"9f2c0a41be77d1c3","edlRev":4},"createdAtMs":1796070000000,"source":"rule","runId":null,"proposals":[],"discarded":["clip-181440-213000"]}
```

`source` is `rule` or `agent`; `runId` is the model run that made an `agent` list (or the "propose again" run), `null` for the one the
transcript job made. `proposals` are `ClipSuggestion`s as before; edits of a card's points (word by word) are not stored: they live
on the page until the shorts are approved.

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
| E2 | Hook card | `hook: "text"` | An opaque box at the top of the safe area over the first 2 s, slid in from the left with `\move` and faded out, in the same ASS file as the captions (`hookCardLayout`, `toAss`). Long text is cut at 90 characters and wrapped to three lines. Without captions the file holds the card alone. |
| E3 | Join transitions | `transitions: "cut" \| "crossfade" \| "slide"` | Hard cut is the default. `crossfade` overlaps each join by 0.3 s (`xfade=fade`, `acrossfade`), `slide` by 0.25 s rounded to frames, 8 frames at 30 fps (`xfade=slideleft`). The overlap is at most a third of the shortest excerpt, and no overlap for a single stretch. The program is shorter by the overlap of every join; the audio and the picture are shortened by the same number of frames, and `wordsOnSegments(words, segments, overlapMs)` puts the captions on the shortened timeline. |
| E4 | Push-in | `pushIn: true` | `scale` with `eval=frame` from 1.00 to 1.06 over each excerpt and `crop` back to the canvas, centred. |
| E5 | Progress bar | `progressBar: true` | A white bar at the bottom edge, 10 px at 1080, that grows with `overlay x='-w+w*t/D'` (`drawbox` cannot take time in its width). |
| E6 | End card | `endCard: {title, line}` | 1.5 s card (title and a line on a plain background, drawtext, Noto Sans) appended after the last frame, with 1.5 s of silence. Appended, not overlaid: an overlay would hide the last 1.5 s of the short. |

Decisions: the transitions and the push-in work on the pieces of the kept list, so a cut of the episode inside one excerpt also becomes
a join of the short (the doc's "never inside one excerpt" holds for the excerpts as the model or the rules chose them, not for an episode
edit made inside one). The optional punch-in on the hook sentence is not built. The end card takes its two lines from the page (the
short's name and a fixed line in the page's language); a project-level brand setting is not built. The panel's defaults add only the hook card;
the preview in the browser does not draw the effects (it shows the captions and the hook card).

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

## Hand-off to a caption and visual stage

The hand-off is the approved clip project plus the `render` job parameters above: an ordered list of segments on the project timeline,
a title and a hook. Anything that polishes a short (animated captions, transitions, overlays) can take that list and the transcript and
render on its own; the words of a short on its own timeline are `wordsOnSegments` (`src/shared/segments.ts`).

**Not built:** a Remotion stage. The repository has no Remotion project, so there is nothing to hand the clip to yet; the render
job with burned-in captions is the last stage that exists. Building Remotion needs its own decision (a dependency, a render worker, a
licence check) and is left as the next step rather than stubbed.

## Cost and consent

Daniel's decision (case S-0866, "rules by themselves, the model on a click"): the proposals the step opens with are made by the rules
and never call a model. The model is reached only by the control "Ask the model for other proposals", one request per click; it is
off by default also where a model is configured (there is no checkbox to leave ticked). Opening the step, a refresh, **Propose again**,
the transcript job and the retry of a failed run make no request (tests with a counting stand-in server pin this).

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

The model id `claude-opus-5-5` is from the release notes and has not been confirmed by a real request.

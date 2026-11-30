# Shorts: the model proposes, ffmpeg cuts a rough preview, the host approves

The **Shorts** step of the project page turns a transcribed episode into two to four short vertical videos. This page is the
contract between the pieces. Everything below is covered by tests with a recorded model answer; no test calls a paid API.

## Flow

```mermaid
flowchart LR
  T[Transcript] --> M[Model: JSON of shorts]
  M --> V[Validation against the transcript]
  V --> P[Proposal cards]
  P --> C[Rough cut: ffmpeg, small, no captions]
  C --> A[Approve]
  A --> R[Render: captions, format, loudness]
  R -.-> X[Caption/visual stage: not built yet]
```

1. **No transcript yet.** The step shows why and offers **Create transcript** (the same preparation chain as the first step:
   the recordings, then the transcript, with the language choice and the progress). Suggesting unlocks when it is done.
2. **Model.** `POST /api/sessions/:sid/project/clips/suggest` with `llm: true` starts a run on the server (`src/server/post/shorts-suggest.ts`, stored in `shorts-suggest.json` next to the project) and answers at once with `{ run }`; `GET` returns the newest run (`running`, `done` with the proposals, or `failed` with `transcript_missing`, `interrupted` or `server_error`). One run per project: a second click while it is active gets the same run, so a refresh or a retry never makes a second model request. The run makes one request (`src/server/post/shorts-agent.ts`).
   The model gets the transcript text and timings (speakers anonymised, flagged moments, the length), never audio or video.
   Stretches the episode edit removed are left out.
3. **Validation** (`validateShorts`, `src/shared/shorts.ts`): see the README section "The shorts agent". The length is measured after the episode edit's cuts. Anything invalid is dropped
   whole; if nothing is left, the built-in rules answer and the reason is in `llmFailure`.
4. **Rough cut** (`short-preview` job, `src/server/post/short-preview.ts`): ffmpeg joins the segments in the short's order
   from the editing copies (480p pictures and the mixed audio) into one 540x960 H.264/AAC file (`previews/<id>.mp4`, `.m4a` for an
   audio-only project). No captions, no loudness pass, no export record. The cut follows the episode edit and the scene layout.
   The editing copies are deleted after an export under the default retention (`keep-exports`), and the rough cuts with them;
   **Prepare again** on the details step brings them back.
5. **Approve** saves a clip project (`clips.json`): `{ id, parentSid, s, e, preset, name, hook?, segments? }`. `s`/`e` are where the
   short lies in the recording; `segments` (two or more, in playing order) is present only for a compilation. Discarding a proposal is
   client-side only.
6. **Render** is the existing `render` job with `params.segments` (or `params.range` for a single moment) plus the caption style and the
   vertical preset. Captions and the sidecar `.srt`/`.vtt` follow the short's own timeline.

## The model's JSON

```json
{"shorts":[{"title":"…","hook":"…","reason":"…","score":8,"segments":[{"startMs":181440,"endMs":193840},{"startMs":15240,"endMs":19080}]}]}
```

The system prompt and the budget rules are in `src/shared/shorts.ts`. A bare list is accepted too. `title` is required (at most 70
characters), `hook` (120) and `reason` (200) are optional, `score` is 0 to 10 (5 when missing).

## Hand-off to a caption and visual stage

The hand-off is the approved clip project plus the `render` job parameters above: an ordered list of segments on the project timeline,
a title and a hook. Anything that polishes a short (animated captions, transitions, overlays) can take that list and the transcript and
render on its own; the words of a short on its own timeline are `wordsOnSegments` (`src/shared/segments.ts`).

**Not built:** a Remotion stage. The repository has no Remotion project, so there is nothing to hand the clip to yet; the render
job with burned-in captions is the last stage that exists. Building Remotion needs its own decision (a dependency, a render worker, a
licence check) and is left as the next step rather than stubbed.

## Cost and consent

One model request per click on **Suggest shorts**, never automatic. The ceiling per click is about 0.34 USD with Opus 5.5 (typical 0.10 to
0.13 USD); the owner's consent covers Opus 5.5 for all SyncRecord features. The model id `claude-opus-5-5` is from the release notes
and has not been confirmed by a real request.

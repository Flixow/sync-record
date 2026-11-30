# ADR 0004: The editor says why a recording starts late

Status: accepted (S-0866). Builds on ADR 0003 (the manifest keeps `takes`, `startedBy`, `joinedAtServerMs`, `admittedAtServerMs`).

## Context

In a real session a guest's microphone and camera began 125 s after the host's: he had joined a running take and began recording 131 s after joining. The editor showed it only as a number in the "Starts at" column and as empty space on his lanes, so the host could not tell a late join from a lost recording.

## Decisions

### N1. One pure rule, `explainStarts` in `src/shared/start-notes.ts`

Input: the manifest (participants, tracks, `takes`), the project's origin (the first recording) and the source offsets. Output: notes.

- A participant gets at most one statement about the start of their first recording, only when that start is later than the first recording of the session by more than `START_NOTE_THRESHOLD_MS` (5 s: a recorder that begins a few seconds after the take is normal, and the host's own tracks usually do).
- The reference is the start of the take the first track belongs to (`track.take`, else the take that was running at its start), and the first recording of the session when the manifest has no takes. Time in the call counts from the later of `joinedAtServerMs` and `admittedAtServerMs`.
- `joined`: they came in more than the threshold after the reference; with the wait from joining to the first recording, or "at once" when that wait is within the threshold. `late`: they were there and recording began later; the manifest does not say why, and the text says so. `laterTake`: their first recording is in a later take and nothing else needs words.
- A later part of one kind of recording of one participant gets its own note with the gap since the previous part ended: `resumed` (`startedBy` recovery) or `part` (any other reason or none). A new screen share (`startedBy` share) gets none.
- Nothing is guessed: a manifest without takes, `startedBy` or capture events yields only what the join times and track starts prove, and often nothing, so the plain offset stays. Capture events are not used: they explain a lost microphone, not a late start, and any reason built from them would be a guess.

### N2. Derived when the project is read, never stored

`GET /api/sessions/:sid/project` adds `project.startNotes`, computed from the manifest as it is at that moment (`ProjectStore.startNotes`). `project.json` is not changed, so projects made before this existed have the notes, old project files open as before, and a project whose manifest is gone (storage cleaned up) simply has none.

### N3. Where and how

The track table (Details step) shows the note under the offset of the participant's earliest track and the part note under the offset of that part. The timeline shows the participant's note, in muted text, in the empty lead of their audio and camera lanes: no pointer events, hidden (invisible, still readable) when the lead is too narrow, and exposed to assistive technology on the first lane of the participant only. The words are in `src/web/i18n/{en,pl}.ts` under `start.*`, durations in the editor's `mm:ss` format. The texts name facts, not faults.

# ADR 0003: A guest's microphone survives an ended or muted track during a take

Status: accepted (S-0866). Builds on ADR 0001 (raw tracks, the local recording is the master, takes are host-controlled).

## Context

In a real session one guest's microphone track ended 125 s into a 439 s take (`endReason: trackEnded`) while the camera recorded to the end. The recorder stopped with the track and nothing started it again. The host was not told. The preview mix then lifted that guest by +15 dB, because the reference level counted the 64 % of the track that is padding.

## Decisions

### M1. A lost microphone is recorded again as a new segment of the same take

When the audio recorder of a take ends with `trackEnded`, the audio track stays `muted` for more than `MUTE_GRACE_MS` (4 s, end reason `trackMuted`), or the recorder gets no chunk for `STALL_MS` (6 s, end reason `stalled`: the device stopped delivering and the browser has not said so; the silence counts only while the tab is visible, because a hidden tab has its timers and chunks throttled, which a local e2e run showed as a false stall), the client opens the microphone again and starts a new recorder. The collector already numbers tracks per participant and kind (`audio.webm`, `audio-2.webm`, ...), so the new recorder is segment 2 of the same take. The time between the segments is not filled: the new track has its own start time, and post-production places each segment at its own offset (the gap keeps its true length). The camera recorder is never touched (ADR 0001, I1). Raw-track settings do not change: the same constraints as the first open (echo cancellation, noise suppression and automatic gain off).

### M2. Retries are bounded and visible

`MAX_ATTEMPTS = 3` attempts, `RETRY_DELAYS_MS = [500, 2000, 5000]`. The same device is asked for if it is still listed, otherwise the default one. A permission refusal (`NotAllowedError`) ends the round at once. The budget is refilled only by a segment that recorded for `STABLE_SEGMENT_MS` (30 s), so a device that flaps every few seconds ends in the failed state instead of producing a stream of tiny segments. When the round is used up the participant sees what happened and one action: a microphone picker (one attempt, no delay). A change in the set of connected microphones starts a new round by itself. A manual pick during a take works in every state. The take run stays open while the microphone is lost, also with no recorder active, so the take banner and the Start button keep working.

### M3. Who is told

The participant: a banner (`role="alert"`) in the room, with the picker once the retries are used up. The host: a banner naming every participant who holds a seat in a running take and is not recording a microphone, with since when and what is the matter (`waiting`: not ready, usually waiting for the microphone permission; `ready`: could record and has not started; `stopped`: stopped by hand; `cameraOnly`; `retrying`; `failed`), a `mic not recorded` tag in the people drawer and on the camera tile. It is a state recomputed from the roster, not an event: it holds while the condition holds and a host who reloads sees it again (the "since" then starts at the reload). A client that is retrying or has failed reports it (`micState`: `retrying` or `failed`) with its presence and the host sees it at once. For everybody else the host derives it from the roster (an active, online participant who is not recording audio while the take runs) after `MIC_ALERT_GRACE_MS` (8 s), which covers a late join and a microphone that never started. People in the lobby, offline or in the call only are not flagged. Z-8530 (level meters, people drawer redesign) had not merged when this was written: the warning is the minimum surface for this task and overlaps with that work in the drawer row.

### M4. Start edge

No path starts the camera without the microphone at the start of a take: `runStart` stops everything when the audio recorder fails to start. Two paths left the microphone missing for the rest of the take and are closed: a failed audio start (the take was marked as attempted and never retried) now goes through the same bounded recovery, and an audio recorder that ended while the camera kept running was never restarted. A participant who joins late or whose devices are not ready is started by the take follower (`syncTakeStart`; covered by `tests/unit/room-takes.test.ts`); the decision and what was missing are in the manifest (`autoStart`), and if the microphone is still not recording after the grace period the host sees the warning. The unexplained 125 s late microphone start of the first real session cannot be read from code; the evidence of M5 will show it next time.

### M5. Manifest evidence

No audio content and no new personal data. Per track: `startedBy` (`take`, `manual`, `recovery`, `share`), `take` (its number), `lastSampleClientMs` (the last chunk that arrived, beside `endClientMs`, the wall time of the stop) and the existing start, end, `endReason` and clock fields. Per participant: `joinedAtServerMs`, `admittedAtServerMs` (when the host let them in from the lobby) and `capture`, a list of `{event, trigger?, attempt?, device?, result?, error?, decision?, missing?, microphones?, atServerMsEstimated}` where `event` is `lost`, `reacquire` (attempt, device `same|default|chosen`, result `ok|failed|gaveUp`), `permission` (result and the error name), `trackMute`, `trackUnmute`, `trackEnded`, `stalled`, `deviceChange` (how many microphones are listed) or `autoStart` (`start` or `wait`, with what is `missing`). The client sends them to `POST /api/sessions/:id/capture-events` (best effort, ids deduplicated, at most 200 kept per participant) and resends what was not acknowledged. `error` is the DOM exception name only.

### M5a. The end of a segment is its last sample

A device can stop delivering before the browser fires `ended` (in the first real session: 12.6 s, plus a 13.1 s run of digital silence that no event explains). Post-production takes the end of a track for the drift estimate from `lastSampleClientMs` when it is more than `STALL_GAP_MS` (3 s) before `endClientMs` (`recordedEndMs`, `src/shared/drift.ts`); otherwise from the wall end as before. Without it the stalled span would count as clock drift (12.6 s of a 3 h take is 1167 ppm, above the usual guard of 1000 ppm and not caught by it). A stall that the browser reports neither as `ended`, `mute` nor as missing chunks, and digital silence in a live track, are not detected during the take; the level files show them afterwards.

### M5b. Collector log

One line per take start and stop, join, admit, presence change (state or microphone state), refused finalize and failed remux: `[session <id>] <what>`, with participant ids and no names.

### M6. Mix balance counts frames that were recorded

`referenceDb` (`src/shared/mic-balance.ts`) measures the loud end and the noise floor of the frames from `signalFrames` (`src/shared/vad.ts`): the padding is left out. Padding is a run of frames at the floor (-100 dB) at the start or the end of a track, or inside it for `MIN_PADDING_RUN_FRAMES` (500, 10 s) or more (a gap between two segments). Shorter runs of exact zeros inside a track are the digital silence of a gated microphone and count. The speech detector keeps using all frames. Too little signal: fewer than `MIN_SIGNAL_FRAMES` (100, 2 s) recorded frames give no reference, and a track without a reference is not lifted. The recipe line that starts the mix signature ends with `balance 2` (after `loudness v2 <target>` of ADR 0002), so a preview mix made under the earlier rule is stale and is made again.

## Not covered

Behaviour on real devices (a USB microphone pulled out, a Bluetooth headset switching profile) is not proven; the tests end the track with an event and refuse to open the device. A microphone that returns on its own after a short `mute` is not split into segments.

# ADR 0002: Level meters for the host and a loudness target for the editor preview

Status: accepted (S-0866, AU4 and AU5). Builds on ADR 0001 (D1: recorders keep the raw track).

## Context

A guest who is hard to hear was found only after the take: the host had no view of how loud anybody was at the source, and the editor preview of a quiet session stayed quiet at full element volume. The product decision (Q7 of the UX redesign) is that level meters are the host's tool and guests get only their own microphone and volume sliders.

## Decisions

### AU4-1. Two different levels, never mixed up

- **Received level** (what I hear): a peak meter on the tile of each participant, read from the audio as it arrives (`TrackMeters`: one `AudioContext`, an `AnalyserNode` per stream never connected to the output, one 100 ms timer). The host's own tile uses the peak of the microphone that is sent, from the level monitor that already runs. It is before the viewer's volume sliders, so turning a guest up does not hide that they are quiet.
- **Source level** (what their microphone gives): the guest's own client measures the recorded microphone (the `LevelMonitor` and `LevelPolicy` of ADR 0001, D9, unchanged) and sends the host a report once a second.

### AU4-2. Transport: a LiveKit data message to the hosts

Topic `sr.mic-level`, payload `{"v":1,"s":<state>,"p":<peak dBFS, integer>,"m":<mic active>}` (under 60 bytes), unreliable, `destinationIdentities` = the active hosts of the roster. Alternatives rejected: the roster status (`api.status`) would put a second write per guest per second on the collector and make it broadcast a roster event to everybody each time; a LiveKit participant attribute is limited to the participant's own metadata, which the tokens forbid (`canUpdateOwnMetadata: false`).

Consequences:

- Guest tokens now carry `canPublishData: true` (they could not publish data before). A guest can therefore send a data message to anybody in the room. This is bounded: nothing reads a data message on the collector, and a client keeps a report only when it is the host's view, only from LiveKit's sender identity (never from the payload) and only for this topic and version. A forged report can at worst show the host a wrong state for one guest, which is something a guest can do to themselves by muting or by being quiet anyway.
- The host stamps a report with its own clock when it arrives. A report older than 4.5 s (three missed reports) is "unknown", a payload that is malformed, oversized or of another version is dropped, and a guest whose call microphone is muted is shown as muted, never as too quiet.
- Nothing in the recording path changes: the numbers are copies of readings the level monitor already takes of the recorder's own stream.

### AU4-3. Thresholds are the existing `LevelPolicy`

No second set of thresholds. "Too quiet" is the policy's `quiet` (the person speaks and the raw peaks of those seconds stay under -46 dBFS over 8 s; ADR 0001, D9, amended in S-1138), "no sound" is `silent`, "clipping" is `clipping`, with the policy's hysteresis and hold times. The meter bar itself is linear in decibels from -60 dBFS (empty) to 0 dBFS (full). The report is sent only while the guest is in the conversation with a recorded microphone; a device that is call-only has no recorded microphone and shows "not reported".

### AU4-4. Meters are for the host only

Per Q7 a guest sees no meter and no level warning on any tile, and the guest's client does not start the received-level meters at all. The guest keeps the level bar of their own microphone in the devices popover and the existing private warning about their own microphone.

### AU4-5. Layout

The meter is an absolutely positioned bar in the corner of the tile, filled by `transform: scale`, so a reading never changes layout in any arrangement (the DOM of the stage is unchanged, ADR 0001). The state is also text: an `aria-label` that changes only when the state changes (not at 10 Hz), a visible tag on the tile ("too quiet", "no sound", "clipping") and words in the people drawer next to the bar.

### AU5. Preview loudness: a static gain from a measurement

`buildMix` measures the integrated loudness of the summed mix (one ffmpeg pass with `loudnorm=print_format=json`, nothing written), computes one gain to -16 LUFS (`previewGainDb`: 0 for silence at or below -70 LUFS, 0 inside 0.5 dB of the target, otherwise between -12 dB and +30 dB, rounded to 0.1 dB) and encodes the mix with `volume=<gain>dB` before the existing `alimiter=limit=0.95`. Rejected: a player-side gain (a browser element cannot exceed 1.0 without Web Audio, which the editor player does not use and which would make the preview differ between players); a one-pass `loudnorm` in the encode (dynamic by default, it would change the balance of the speakers).

The mix signature gains a first line naming the recipe (`loudness v2 -16`), so every preview made before is reported stale and rebuilt by preparing the recordings again. The special case that treated an older signature without boosts as current is removed, because it would have kept old previews. The conformed track files, the exports (their own two-pass normalisation) and the recorded files are not changed.

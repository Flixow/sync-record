# SyncRecord: audio levels

How the product talks about the sound of a conversation and its recording. Only the terms of the level meters, of the editor preview and of the studio look are defined here so far.

## Language

**Recorded track**:
The raw, unprocessed sound or picture of one participant, written on their own device. It is the master; nothing in the conversation changes it.
_Avoid_: source file (ambiguous with the call's copy), stem

**Level state**:
The judgement of a participant's recorded microphone over the last seconds: fine, too quiet, no sound or clipping. Made by the participant's own client.
_Avoid_: mic status, volume warning

**Received level**:
How loud the sound of a participant is as it arrives at the viewer, drawn as the meter on the tile. It says what the viewer hears, not what the guest's microphone gives.
_Avoid_: output level, volume

**Source level**:
The level state and the last peak of a guest's microphone as the guest's client reports it to the host. It says what the guest's microphone gives, before the network.
_Avoid_: input level, mic level (alone)

**Level warning**:
The host's notice that a guest's source level is too quiet, silent or clipping, shown on the guest's tile and in the people drawer.
_Avoid_: mic alert

**Preview mix**:
The one audio file the editor plays: every recorded track lifted to a common level, summed, brought to the preview loudness and limited. Exports are made separately.
_Avoid_: proxy audio, mix proxy

**Preview loudness**:
The integrated loudness the preview mix aims for, -16 LUFS.
_Avoid_: normalisation target

**Studio**:
One of five shared virtual rooms the host picks for a conversation; each person sits on a seat and is shown over the picture of that seat.
_Avoid_: virtual background, scene (a scene is a stretch of the episode)

**Studio recording**:
The picture of one person over their seat as it was recorded during a take, kept beside their camera recording. It can stop and start again during a take, so a person has one or more of them per take.
_Avoid_: studio track (a track is also the raw one), virtual camera

**Studio look**:
How a fragment or the whole episode shows each person who has a studio recording: as recorded in the studio, with their camera standing in for any moment the studio recording is missing.
_Avoid_: studio layout (a layout is how many pictures are on screen and where)

**Plain tiles**:
The other look: the raw camera of each person, as recorded. One can always return to it, because the camera recordings are never changed.
_Avoid_: raw mode, no studio

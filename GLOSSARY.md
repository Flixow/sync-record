# SyncRecord: audio levels

How the product talks about the sound of a conversation and its recording. Only the terms of the level meters and of the editor preview are defined here so far.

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

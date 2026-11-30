# Episode timeline

A video-editor style view in the Episode step: what was recorded per participant, what the episode shows and plays at every moment,
and a way to change what is on the canvas for a stretch of time.

## What it shows

Top to bottom, on one shared time axis:

| Lane | Source of the data |
| --- | --- |
| Ruler | project duration, tick step follows the zoom |
| Picture (program) | `SceneState.scenes`: the scenes the episode uses now (automatic plan with the manual overrides on top). A block carries the main source, the layout when it shows several, and a mark when the stretch is manual |
| Sound (program) | the participant the voice detector hears speaking (the loudest one when several do), from the level files of the microphones after the lift described below. The preview mix and the export contain every microphone, so this lane says whose voice carries the moment |
| per participant: Audio | level bars of the participant's microphone tracks (the level files, one lane per participant, several segments combined, after the lift) |
| per participant: Camera, Screen | the stretches of the project in which the participant's camera / screen share exists (`offsetMs`, `timelineDurationMs`) |

A participant without a camera has an Audio lane only; the picture lane shows his name card while he is the main source.
Removed ranges (the cut list of the transcript editor) are hatched over all lanes. The playhead is one line over all lanes.

## Moving

- Click anywhere on the lanes: the player jumps there (`Stage.seek`). The transcript, the layout preview and the old overview strip follow, as they do for every seek.
- Click a word in the transcript: `Stage.seek` is already called; the timeline follows through `Stage.onSeek` and scrolls the playhead into view.
- A range slider over the whole episode scrubs the playhead (`aria-valuetext` is the clock). Arrow keys on the lanes move by 1 s, with Shift by 10 s; Home/End jump to the ends.
- Zoom: buttons, Ctrl/Cmd + wheel (around the pointer), Fit. The lanes scroll horizontally. While playing the view follows the playhead (option "Follow playback"). The same option governs the transcript column: on, it scrolls to the line and word being played (also after a seek) until the user scrolls it by hand; off, neither the timeline nor the transcript scrolls by itself.

## Editing the canvas

Pointer drag on the lanes selects a range (snapped to 100 ms, at least 200 ms); a click on the Picture lane selects the scene under it. The
selection panel offers:

- **Main picture**: any source the layouts can show (cameras, screens, name cards), taken from `SceneState.sources`. Writes `SceneOverride { s, e, sources: [picked, ...rest of the scene at the start] }`.
- **Layout**: any layout id. Writes `SceneOverride { s, e, layout }`.
- **Automatic again**: `SceneState.resetRange(s, e)` drops every override touching the range.

This is the same data and the same calls as the scene table of the layout fold, so there is one source of truth: the override list in
`scenes.json` (saved with the revision check, undo/redo history in `SceneState`, one undo step per change, picked up by the preview and by the
export). The timeline has Undo, Redo and "All automatic" for the whole plan next to its own save status. No new storage, no new endpoint.

What it does not do: change audio. Every microphone is always in the mix; the Sound lane is information. Choosing a source "for audio" would
be a second plan next to the scene plan and is not part of this change.

## Cuts on the timeline

The timeline edits the same cut list as the transcript (`Stage.edit`, `shared/edl.ts`): one history, one autosave with the revision check, the player
skips the cut stretches, the export and the clips apply them. A cut needs no words, so it works on a stretch that has only a screen share and in a
recording without a transcript. D4: deleting a scene removes its *time* from the episode (ripple); "Automatic again" removes the manual *choice* and
leaves the time where it is.

- **Cut**: with a selection, `Delete` / `Backspace` on the lanes or the toolbar button **Cut selection**. A scene is a selection after one click on the picture lane, so `Delete` cuts the scene.
- **Keep only selection** cuts everything else. **Restore** puts back whatever of the selection was cut.
- **I / O** mark the start and the end of a stretch at the playhead; with both set (the end after the start) the stretch is selected.
- A cut stretch is a block over all lanes: a click selects it, `Enter` / `Space` restores it, and dragging one of its two edges (T3) moves that edge. With a
  transcript the edge snaps to a word edge within 8 px (a cut starts after a word ends and ends before the next word starts); dragging into a neighbour joins them.
  One drag is one undo step. The cut keeps at least 200 ms.
- `Ctrl/Cmd+Z` on the lanes undoes whatever was done last: a scene change (the scene plan has its own history) or a cut.

### Automatic trim of the lead-in

The wait before the second participant arrives is data, not silence: every source has its start on the project timeline (`offsetMs`), so
`shared/trim.ts` (`leadIn`) takes the earliest microphone or camera of each participant (a screen share alone does not count) and cuts
`[0, second participant's start - 3 s)` when that is at least 10 s. Nothing is cut for a single participant. The conform job writes it
as revision 1 of `edl.json` with `autoTrim: { kind: "leadIn", ms }`, only when the file is at revision 0, so a user's edit (or a later
**Prepare again**) is never overwritten; the record of the trim is carried through every later save. The page reads the file again when the preparation
finishes (`EditState.pull`, only when nothing is unsaved). The banner above the timeline says what was cut and offers **Restore** (one undo step) and
**Change** (selects the cut and scrolls to its edge). The tail after the last participant left is not trimmed.

## Late starts

A participant whose first recording begins more than 5 s after the first recording of the session gets one sentence in the empty lead of their lanes (and in the track table): when they joined, how long after joining recording began, or that the reason is not recorded. A later part of the same recording (the microphone was opened again) is told in the track table with the length of the gap. The rule is `explainStarts` (`src/shared/start-notes.ts`, ADR 0004). The sentence takes no pointer events, hides when the lead is too narrow, and is read out once per participant.

## Context menu

A right click (long press on a touch screen, `Ctrl`+click on macOS, the `Menu` key or `Shift+F10` on the focused lanes) opens `views/context-menu.ts`:
`role="menu"` with `menuitem` rows, submenus, arrow keys, `Home` / `End`, type-ahead, `Esc` and focus return, kept inside the viewport and closed by an outside press, a scroll or a resize.
The rules of the keyboard and of the placement are in `lib/menu-model.ts`. The entries depend on what is under the pointer:

| Target | Entries |
| --- | --- |
| Picture lane (the scene is selected first when it is not in the selection) | Show source ▸, Layout ▸, Properties… (focuses the inspector), Split here, Reset to automatic, Cut from the episode, Keep only selection, zoom |
| Audio, camera or screen lane | Show this person here, Cut selection, Keep only selection, zoom |
| Ruler or empty area | Split here, Cut selection, Keep only selection, zoom |
| Cut stretch | Restore, Restore and select |

"Add marker" is not in the menu: there is no store for markers of the editor yet (the highlights come from the recording).

## Splits

A scene is the result of a plan, and neighbours that show the same thing are merged, so a split that changes nothing would vanish. `ScenePlan.splits` keeps hard split
points (`addSplit`, `SceneState.split`, `Ctrl/Cmd+B` at the playhead or "Split here"): `applyOverrides` and `mergeScenes` do not merge across them. They are part of the plan history (one undo step),
`resetRange` drops the ones inside a range, `clearOverrides` drops all. `scenes.json` is `schemaVersion: 2`; a version 1 file is read with no splits. The render merges equal neighbours after the cuts
(`remapScenes`), so a split changes the timeline and the preview of scenes, not the picture of the export.

## Structure

- `src/shared/episode-timeline.ts`: pure model (lanes of a project, loudest-participant runs, zoom and range maths, override for a range) with unit tests.
- `src/web/views/episode-timeline.ts`: the view. Lanes are laid out in one scroll area; waveform, sound and ruler are painted on a canvas that covers the visible window only (sticky), so a long episode at high zoom never allocates a huge canvas.
- `src/web/views/scene-sources.ts`: the names of the sources, shared with the layout panel (one place that turns a `LayoutSource` into a participant label).
- The layout panel receives the `SceneState` from the page instead of creating it, so the fold and the timeline edit one plan.

## Quiet microphones

A microphone recorded far under the others (project 786efff994197fc56c3c: one track peaks at -39 dBFS, the other at -3) is lifted by `shared/mic-balance`
before anything compares tracks: a static boost per microphone toward the loudest one (the 99th percentile of its level frames), 0 for a track within 10 dB of it, at most 48 dB.
Voice activity, scene planning, silence detection, the transcript, the sound lane, the preview mix (`proxies/mix.m4a`, signature includes the boosts) and the export all use the same boost.
Without it a quiet speaker is never "speaking" (the detector needs -50 dBFS), is never the main picture and is inaudible next to a loud track.
The speech engine gets the same lift: the PCM of a lifted microphone is extracted with the boost, and a speech segment of a lifted track whose loud part
(90th percentile of its frames) stays more than 10 dB under that track's loud end is dropped as noise (`dropNoiseSegments`), since the lift brings the noise of a quiet
microphone up to the level of the other voices. A project prepared before the lift has a preview mix without it: the project state reports `mixStale`
(the mix has no signature, or one with other boosts) and the page offers **Rebuild the sound**, which runs the conform job again (it keeps every output that is still valid). Opening a project never starts a job.
A transcript written before the lift is not redone by that button: use **Transcribe again** in the Details step.

## Editor layout

All five steps share one editor shell (the page carries `shell-editor`, `data-step` names the step): in windows of at least 1000 x 660 px the topbar and
the step bar have the same place, size and type in every step (asserted by `tests/e2e/editor-shell.spec.ts` at 1440 x 900 and 1920 x 1080), the page does
not scroll and each column scrolls inside. Below that the plain flow of cards stays. The columns below the step bar, and why:

| Step | Columns | Reason |
| --- | --- | --- |
| Prepare | transcript, step, player | a checklist and one button need little room; the transcript fills in at the left while it is written; the player is a reference |
| Episode | transcript, player, inspector, timeline docked | the benchmark: the picture and the timeline are what the work is about |
| Shorts | transcript, proposal cards in a grid, player | cards are read side by side (several columns on wide windows); the 9:16 preview plays at the right while the cards are read |
| Cover and text | transcript, forms, player | forms keep a readable line length inside the wide column |
| Details | transcript, the step across two columns | it is a place to look things up, with no player |

A step without a player yet (nothing prepared) takes the room of both right-hand columns. The stray "1.00 « - + »" control seen over the previews is not part of
the page: no code of this repository draws it. It is the overlay of a speed-control browser extension, which puts one on every `<audio>` and `<video>` element
(the player is one audio element, the preview canvas holds the video elements), hence twice and at the top-left corner of each.

The Episode step is an editor in windows of at least 1000 x 600 px: the transcript, the player and the inspector (what the timeline says about the selected stretch, the layout and the export settings)
side by side on top, the timeline docked under them across the whole width, and the page itself does not scroll (each part scrolls inside). Smaller windows keep the plain flow of cards.

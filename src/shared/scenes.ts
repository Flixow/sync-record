// Scenes: which sources are on screen when, decided from who is speaking. Pure functions over immutable values.
//
// planScenes turns the level tracks of the microphones into a gap-free list of scenes (active speaker switching). A
// plan is those automatic scenes plus manual overrides on top; applyOverrides layers them, remapScenes carries the
// result through the edit decision list, and the plan helpers with their history make every manual change undoable.

import { toOutput, type Edl } from "./edl.js";
import { effectiveLayout, type Fit, type LayoutId } from "./layout.js";
import { LEVEL_FLOOR_DB, LEVEL_FRAME_MS } from "./project.js";
import type { SceneLook } from "./studio-scene.js";
import { DEFAULT_VAD, speechFrames, type VadOptions } from "./vad.js";

export type Rhythm = "calm" | "balanced" | "lively";

export interface ActivityTrack {
  /**
   * The source that is shown while this track's owner speaks: for a camera the id of the video source, whichever audio
   * source carries the microphone (the caller pairs them). A "screen" track is a picture to feature, never a speaker.
   */
  id: string;
  /** The microphone level, dBFS RMS per 20 ms frame (the level track of the conform step). Unused for a screen. */
  levels: Int8Array;
  /** Default "camera". */
  kind?: "camera" | "screen";
  /** A screen only: the stretch of the project timeline (ms) in which it is shared. Absent = shared for the whole recording. */
  range?: { s: number; e: number };
  /** Speech flags per frame when already computed; otherwise they are computed from `levels` and the other tracks' levels. */
  speech?: Uint8Array;
}

export interface SceneParams {
  /** No scene is shorter than this (before the rhythm's factor), except that nothing can be longer than the recording. */
  minDwellMs: number;
  /** A challenger takes over from the speaker who is on screen only when it is this much louder (dB) on its own microphone while both speak. */
  hysteresisDb: number;
  /** The speaker on screen stays active this long after they stop. */
  hangoverMs: number;
  /** Scales the dwell (calm 1.6x, balanced 1x, lively 0.7x) and sets how short an interjection still counts (700, 400, 250 ms). */
  rhythm: Rhythm;
  layout: LayoutId;
  fit?: Fit;
  /**
   * What to show when nobody speaks or several speak at once (for longer than a moment): all cameras ("wide": grid or
   * side by side) or the last active speaker ("keep"). With a screen the last speaker's camera always stays.
   */
  fallback: "wide" | "keep";
  /**
   * Which picture a camera is shown as where the person has a studio recording (ADR 0001, D18): "studio" the person over their seat, "plain" the
   * raw camera. Absent: the studio where the project has one, plain tiles where it has none. Set for the whole episode by `setLook`.
   */
  look?: SceneLook;
  /** "off": the screen is never featured (every screen track is ignored while there is a camera to show); absent: screens are featured while they are shared. */
  screen?: "off";
}

export const DEFAULT_SCENE_PARAMS: SceneParams = { minDwellMs: 2500, hysteresisDb: 4, hangoverMs: 600, rhythm: "balanced", layout: "solo", fallback: "keep" };

/** Dwell factor and the interjection limit of each rhythm. */
export const RHYTHMS: Record<Rhythm, { dwell: number; ignoreMs: number }> = {
  calm: { dwell: 1.6, ignoreMs: 700 },
  balanced: { dwell: 1, ignoreMs: 400 },
  lively: { dwell: 0.7, ignoreMs: 250 },
};

/** The shortest scene `planScenes` produces for these params (the recording's own length aside). */
export const effectiveMinDwellMs = (params: SceneParams): number => Math.round(params.minDwellMs * RHYTHMS[params.rhythm].dwell);

/** Simultaneous speech without a louder voice for longer than this is shown as "several speak at once". */
const CROSSTALK_MS = 1500;
/** A new speaker is on screen this long before their first speech frame (when nobody else is speaking then): the first syllable is often too soft to register. */
const LEAD_IN_MS = 150;
/** Half-width in frames of the window over which two voices' loudness is compared. */
const COMPARE_HALF_WINDOW = 2;
/** A screen share this close to the start or end of the recording is treated as covering it. */
const SHARE_EDGE_MS = 1000;

export interface Scene {
  /** ms on the project timeline; the scenes of a list tile [0, duration] without gaps. */
  s: number;
  e: number;
  layout: LayoutId;
  /** Ordered, the first is the featured source (the active speaker or the screen). Every source of the project that the layout may show. */
  sources: string[];
  fit?: Fit;
  /** What the cameras of this scene are shown as; absent in a project without a studio recording. See `SceneParams.look`. */
  look?: SceneLook;
}

const NONE = -1;
const MULTI = -2;
const WIDE = -3;

interface Run {
  /** A speaker index (>= 0), or NONE, MULTI, WIDE. */
  label: number;
  /** Frames [s, e). */
  s: number;
  e: number;
}

/** Per-frame speaker: who is on screen, from the speech flags and levels of the camera tracks. */
function labelFrames(flags: Uint8Array[], levels: Int8Array[], frames: number, params: SceneParams): Int8Array {
  const count = flags.length;
  const hang = Math.ceil(params.hangoverMs / LEVEL_FRAME_MS);
  const crosstalk = Math.ceil(CROSSTALK_MS / LEVEL_FRAME_MS);
  // loudness of a voice while it is speaking: mean power over a short window, only counting frames flagged as speech
  const prefix = flags.map((track, index) => {
    const sums = new Float64Array(frames + 1);
    for (let frame = 0; frame < frames; frame++) {
      const power = track[frame] === 1 ? 10 ** ((levels[index]?.[frame] ?? LEVEL_FLOOR_DB) / 10) : 0;
      sums[frame + 1] = (sums[frame] as number) + power;
    }
    return sums;
  });
  const loudness = (index: number, frame: number): number => {
    const sums = prefix[index] as Float64Array;
    const from = Math.max(0, frame - COMPARE_HALF_WINDOW);
    const to = Math.min(frames, frame + COMPARE_HALF_WINDOW + 1);
    return 10 * Math.log10(((sums[to] as number) - (sums[from] as number)) / (to - from) + 1e-12);
  };

  const labels = new Int8Array(frames);
  const voiced = new Uint8Array(frames);
  let previous = NONE;
  let held = NONE;
  let heldAt = -Infinity;
  let contest = 0;
  const speaking: number[] = [];
  for (let frame = 0; frame < frames; frame++) {
    speaking.length = 0;
    for (let index = 0; index < count; index++) if ((flags[index] as Uint8Array)[frame] === 1) speaking.push(index);
    let label: number;
    if (speaking.length === 0) {
      label = held >= 0 && frame - heldAt <= hang ? held : NONE;
      contest = 0;
    } else if (speaking.length === 1) {
      label = speaking[0] as number;
      contest = 0;
    } else {
      // several voices at once: the one on screen stays unless another is clearly louder on its own microphone
      let top = speaking[0] as number;
      let topLevel = loudness(top, frame);
      for (const index of speaking) {
        const level = loudness(index, frame);
        if (level > topLevel) {
          top = index;
          topLevel = level;
        }
      }
      const incumbent = speaking.includes(previous) ? previous : -1;
      if (incumbent >= 0) {
        label = top !== incumbent && topLevel >= loudness(incumbent, frame) + params.hysteresisDb ? top : incumbent;
      } else {
        let second = -Infinity;
        for (const index of speaking) if (index !== top) second = Math.max(second, loudness(index, frame));
        label = topLevel >= second + params.hysteresisDb ? top : MULTI;
      }
      contest = label === top && label !== incumbent ? 0 : contest + 1;
      if (contest > crosstalk) label = MULTI;
    }
    if (label >= 0 && speaking.length > 0) {
      held = label;
      heldAt = frame;
    }
    labels[frame] = label;
    voiced[frame] = speaking.length > 0 ? 1 : 0;
    previous = label;
  }
  const lead = Math.ceil(LEAD_IN_MS / LEVEL_FRAME_MS);
  for (let frame = 1; frame < frames; frame++) {
    const label = labels[frame] as number;
    if (label < 0 || voiced[frame] === 0 || labels[frame - 1] === label) continue;
    for (let back = frame - 1; back >= Math.max(0, frame - lead) && voiced[back] === 0 && labels[back] !== label; back--) labels[back] = label;
  }
  return labels;
}

function toRuns(labels: Int8Array): Run[] {
  const runs: Run[] = [];
  for (let frame = 0; frame < labels.length; frame++) {
    const label = labels[frame] as number;
    const last = runs[runs.length - 1];
    if (last && last.label === label) last.e = frame + 1;
    else runs.push({ label, s: frame, e: frame + 1 });
  }
  return runs;
}

/** Joins neighbours with the same label. */
function joinRuns(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const run of runs) {
    const last = out[out.length - 1];
    if (last && last.label === run.label) last.e = run.e;
    else out.push({ ...run });
  }
  return out;
}

/**
 * A speaker whose run holds less than `ignoreFrames` frames of their own speech is an interjection: the picture stays with whoever was on screen
 * (the run before it; the first run of the recording joins the one after it). One pass from the start: the runs already passed only grow when a
 * later one joins them, and a longer run never holds less speech, so nothing behind the pass needs a second look. Speech is counted with
 * prefix sums, so the whole pass is linear in the frames and the runs (the earlier loop re-scanned every run per merge: 53 s on a 3 h take).
 */
function absorbInterjections(input: Run[], flags: Uint8Array[], ignoreFrames: number): Run[] {
  const sums = flags.map((own) => {
    const out = new Int32Array(own.length + 1);
    for (let frame = 0; frame < own.length; frame++) out[frame + 1] = (out[frame] as number) + (own[frame] === 1 ? 1 : 0);
    return out;
  });
  const spoken = (run: Run): number => {
    const own = sums[run.label] as Int32Array;
    const last = own.length - 1;
    return (own[Math.min(run.e, last)] as number) - (own[Math.min(run.s, last)] as number);
  };
  const out: Run[] = [];
  let next = 0;
  while (next < input.length) {
    let run: Run = { ...(input[next++] as Run) };
    // the first run of the recording has nobody before it: it joins the one after it until it holds enough speech or nothing is left
    while (out.length === 0 && run.label >= 0 && spoken(run) < ignoreFrames && next < input.length) {
      const after = input[next++] as Run;
      run = { label: after.label, s: run.s, e: after.e };
    }
    const top = out[out.length - 1];
    if (top && (top.label === run.label || (run.label >= 0 && spoken(run) < ignoreFrames))) top.e = run.e;
    else out.push(run);
  }
  return out;
}

/** Nobody speaks, or several do: "wide" shows everybody, otherwise the last speaker stays (the next one before the first). */
function resolveFallback(runs: Run[], wide: boolean): Run[] {
  const neutral = (label: number): boolean => label === NONE || label === MULTI;
  if (wide) return joinRuns(runs.map((run) => (neutral(run.label) ? { ...run, label: WIDE } : run)));
  let last = runs.find((run) => !neutral(run.label))?.label ?? 0;
  return joinRuns(
    runs.map((run) => {
      if (neutral(run.label)) return { ...run, label: last };
      last = run.label;
      return run;
    }),
  );
}

/**
 * Gives the shortest too-short scene the label of its longer neighbour (the earlier one on a tie, the earliest of equally short scenes first),
 * again and again, until none is shorter than the dwell. The scenes are a linked list and the too-short ones a heap ordered by (length, start),
 * so every merge costs a heap step instead of a scan of all scenes.
 */
function enforceDwell(input: Run[], dwellMs: number, durationMs: number): Run[] {
  interface Node {
    run: Run;
    before: Node | null;
    after: Node | null;
    alive: boolean;
    /** Bumped on every change of the run, so heap entries of an older shape are skipped. */
    version: number;
  }
  interface Entry {
    length: number;
    s: number;
    node: Node;
    version: number;
  }
  const length = (run: Run): number => Math.min(run.e * LEVEL_FRAME_MS, durationMs) - run.s * LEVEL_FRAME_MS;
  const nodes: Node[] = input.map((run) => ({ run: { ...run }, before: null, after: null, alive: true, version: 0 }));
  nodes.forEach((node, index) => {
    node.before = nodes[index - 1] ?? null;
    node.after = nodes[index + 1] ?? null;
  });
  const heap: Entry[] = [];
  const earlier = (a: Entry, b: Entry): boolean => a.length < b.length || (a.length === b.length && a.s < b.s);
  const push = (node: Node): void => {
    const entry: Entry = { length: length(node.run), s: node.run.s, node, version: node.version };
    if (entry.length >= dwellMs) return;
    heap.push(entry);
    for (let at = heap.length - 1; at > 0; ) {
      const parent = (at - 1) >> 1;
      if (!earlier(heap[at] as Entry, heap[parent] as Entry)) break;
      [heap[at], heap[parent]] = [heap[parent] as Entry, heap[at] as Entry];
      at = parent;
    }
  };
  const pop = (): Entry | undefined => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
      heap[0] = last;
      for (let at = 0; ; ) {
        const left = at * 2 + 1;
        const right = left + 1;
        let best = at;
        if (left < heap.length && earlier(heap[left] as Entry, heap[best] as Entry)) best = left;
        if (right < heap.length && earlier(heap[right] as Entry, heap[best] as Entry)) best = right;
        if (best === at) break;
        [heap[at], heap[best]] = [heap[best] as Entry, heap[at] as Entry];
        at = best;
      }
    }
    return top;
  };
  for (const node of nodes) push(node);
  let count = nodes.length;
  while (count > 1) {
    const entry = pop();
    if (!entry) break;
    const shortest = entry.node;
    if (!shortest.alive || entry.version !== shortest.version) continue;
    const { before, after } = shortest;
    const target = !before || (after && length(after.run) > length(before.run)) ? (after as Node) : before;
    // the scene takes the target's label and joins it, and the scene on its other side too when that shows the same
    const other = target === before ? after : before;
    const outer = other && other.run.label === target.run.label ? other : shortest;
    for (const node of outer === shortest ? [shortest] : [shortest, outer]) {
      node.alive = false;
      count -= 1;
    }
    if (target === before) {
      target.run.e = outer.run.e;
      target.after = outer.after;
      if (target.after) target.after.before = target;
    } else {
      target.run.s = outer.run.s;
      target.before = outer.before;
      if (target.before) target.before.after = target;
    }
    target.version += 1;
    push(target);
  }
  const runs: Run[] = [];
  for (let node: Node | null = nodes.find((candidate) => candidate.alive) ?? null; node; node = node.after) runs.push(node.run);
  return runs;
}

const sameSources = (a: string[], b: string[]): boolean => a.length === b.length && a.every((id, index) => id === b[index]);

/** Two scenes show the same thing. */
export function sameScene(a: Scene, b: Scene): boolean {
  return a.layout === b.layout && a.fit === b.fit && a.look === b.look && sameSources(a.sources, b.sources);
}

/** Joins neighbours that show the same thing, except across a hard split (a boundary the user made, which stays even when both sides look alike). */
export function mergeScenes(scenes: Scene[], splits: readonly number[] = []): Scene[] {
  const hard = new Set(splits);
  const out: Scene[] = [];
  for (const scene of scenes) {
    const last = out[out.length - 1];
    if (last && sameScene(last, scene) && !hard.has(scene.s)) last.e = scene.e;
    else out.push({ ...scene, sources: [...scene.sources] });
  }
  return out;
}

/** A stretch of the project timeline in which one screen is featured. */
export interface ShareInterval {
  /** The screen source shown. */
  id: string;
  s: number;
  e: number;
}

/**
 * The stretches in which a screen is featured, sorted, without overlaps or gaps shorter than `SHARE_EDGE_MS`. Every screen
 * track is one share (its `range`, or the whole recording without one; a range within a second of the recording's edge
 * reaches it, as tracks start a few hundred ms apart). Where shares overlap, the one that started last is featured (a
 * window shared after another is the one being talked about); a gap of a second or less between two shares is held by the
 * earlier one, so a re-share does not flash the cameras.
 */
export function shareIntervals(screens: ActivityTrack[], durationMs: number): ShareInterval[] {
  const shares = screens
    .map((track) => {
      const range = track.range;
      const s = range && range.s > SHARE_EDGE_MS ? Math.max(0, range.s) : 0;
      const e = range && range.e < durationMs - SHARE_EDGE_MS ? Math.min(durationMs, range.e) : durationMs;
      return { id: track.id, s, e };
    })
    .filter((share) => share.e > share.s);
  const bounds = [...new Set(shares.flatMap((share) => [share.s, share.e]))].sort((a, b) => a - b);
  const pieces: ShareInterval[] = [];
  for (let index = 0; index + 1 < bounds.length; index++) {
    const from = bounds[index] as number;
    const to = bounds[index + 1] as number;
    // the active share that started last wins; of equal starts the later track
    let featured: ShareInterval | null = null;
    for (const share of shares) if (share.s <= from && share.e >= to && (featured === null || share.s >= featured.s)) featured = share;
    if (featured === null) continue;
    const last = pieces[pieces.length - 1];
    if (last && last.id === featured.id && last.e >= from) last.e = to;
    else pieces.push({ id: featured.id, s: from, e: to });
  }
  for (let index = 0; index + 1 < pieces.length; index++) {
    const piece = pieces[index] as ShareInterval;
    const next = pieces[index + 1] as ShareInterval;
    if (next.s - piece.e <= SHARE_EDGE_MS) piece.e = next.s;
  }
  return pieces;
}

/**
 * Active speaker switching. The cameras are the speakers; speech comes from `speechFrames` of src/shared/vad.ts, so a
 * quiet copy of one voice on another's microphone is not that person talking. In order:
 *  1. per 20 ms frame, who is on screen: the one speaking; when several speak, the one already on screen stays unless
 *     another is `hysteresisDb` louder on its own microphone; simultaneous speech nobody wins for 1.5 s is "several at
 *     once"; after the last speech the speaker stays for `hangoverMs`; a new speaker is on screen 150 ms before their
 *     first speech frame (a soft first syllable is below the speech threshold), never over somebody else's speech;
 *  2. a speaker with less speech than the rhythm's interjection limit leaves the picture with whoever was on screen;
 *  3. "nobody" and "several at once" become a wide scene or hold the last speaker (`fallback`);
 *  4. the shortest scene below the dwell (`effectiveMinDwellMs`) joins its longer neighbour, until none is left.
 * The scene list covers [0, durationMs] with no gaps or overlaps, is deterministic, and no scene is shorter than the
 * dwell unless the whole recording is. A screen is featured during its share (`shareIntervals`: a screen track without
 * `range` is shared for the whole recording, one with `range` for that stretch, several screens one after another): the
 * layout is screen-camera with that share's screen first and only the camera beside it follows the speaker, and between
 * shares the cameras follow the speaker on their own. `params.screen === "off"` ignores the screens altogether (unless
 * there is no camera to show instead). When no switching can change the picture (one camera, side by side, grid) the
 * result is a single scene per stretch.
 */
export function planScenes(tracks: ActivityTrack[], durationMs: number, params: SceneParams, vad: VadOptions = DEFAULT_VAD): Scene[] {
  const scenes = planCameraScenes(tracks, durationMs, params, vad);
  return params.look === undefined ? scenes : scenes.map((scene) => ({ ...scene, look: params.look as SceneLook }));
}

function planCameraScenes(tracks: ActivityTrack[], durationMs: number, params: SceneParams, vad: VadOptions = DEFAULT_VAD): Scene[] {
  if (!(durationMs > 0) || tracks.length === 0) return [];
  const cameras = tracks.filter((track) => track.kind !== "screen");
  const screens = tracks.filter((track) => track.kind === "screen");
  if (cameras.length === 0) return [{ s: 0, e: durationMs, layout: "solo", sources: screens.map((track) => track.id), ...(params.fit === undefined ? {} : { fit: params.fit }) }];
  const shares = params.screen === "off" ? [] : shareIntervals(screens, durationMs);
  const first = shares[0];
  if (!first) return planStretch(cameras, undefined, durationMs, params, vad);
  if (shares.length === 1 && first.s === 0 && first.e === durationMs) return planStretch(cameras, first.id, durationMs, params, vad);

  // The screens are shared for parts of the recording: the screen layout there, the speaker-led plan of the cameras elsewhere. Every stretch plan
  // reads the same speech, so it is found once here instead of once per screen.
  const voiced = cameras.length < 2 ? cameras : cameras.map((track, index) => (track.speech ? track : { ...track, speech: speechFrames(track.levels, vad, cameras.filter((_, other) => other !== index).map((other) => other.levels)) }));
  const cameraPlan = planStretch(voiced, undefined, durationMs, params, vad);
  const sharePlans = new Map<string, Scene[]>();
  const part = (scenes: Scene[], from: number, to: number): Scene[] => scenes.map((scene) => ({ ...scene, s: Math.max(scene.s, from), e: Math.min(scene.e, to) })).filter((scene) => scene.e > scene.s);
  const out: Scene[] = [];
  let at = 0;
  for (const share of shares) {
    let plan = sharePlans.get(share.id);
    if (!plan) {
      plan = planStretch(voiced, share.id, durationMs, params, vad);
      sharePlans.set(share.id, plan);
    }
    out.push(...part(cameraPlan, at, share.s), ...part(plan, share.s, share.e));
    at = share.e;
  }
  out.push(...part(cameraPlan, at, durationMs));
  return mergeScenes(out);
}

/** The plan of the whole recording with at least one camera: with `screenId` it is featured throughout, without it there is no screen. */
function planStretch(cameras: ActivityTrack[], screenId: string | undefined, durationMs: number, params: SceneParams, vad: VadOptions): Scene[] {
  const withScreen = screenId !== undefined;
  const fit = params.fit === undefined ? {} : { fit: params.fit };
  const ids = cameras.map((track) => track.id);
  const whole = (layout: LayoutId, sources: string[]): Scene[] => [{ s: 0, e: durationMs, layout, sources: [...sources], ...fit }];
  // without a screen to feature, screen-camera shows the cameras like a grid
  const baseLayout: LayoutId = params.layout === "screen-camera" && !withScreen ? "grid" : params.layout;

  const showsEveryone = !withScreen && (baseLayout === "side-by-side" || baseLayout === "grid");
  if (cameras.length === 1 || showsEveryone) {
    return whole(withScreen ? "screen-camera" : effectiveLayout(baseLayout, cameras.length), withScreen ? [screenId, ...ids] : ids);
  }

  const frames = Math.ceil(durationMs / LEVEL_FRAME_MS);
  const levels = cameras.map((track) => track.levels);
  const flags = cameras.map((track, index) => track.speech ?? speechFrames(track.levels, vad, levels.filter((_, other) => other !== index)));
  const labels = labelFrames(flags, levels, frames, params);
  const dwell = effectiveMinDwellMs(params);
  let runs = toRuns(labels);
  runs = absorbInterjections(runs, flags, Math.ceil(RHYTHMS[params.rhythm].ignoreMs / LEVEL_FRAME_MS));
  runs = resolveFallback(runs, params.fallback === "wide" && !withScreen);
  runs = enforceDwell(runs, dwell, durationMs);

  const sceneOf = (run: Run): Scene => {
    const s = run.s * LEVEL_FRAME_MS;
    const e = Math.min(run.e * LEVEL_FRAME_MS, durationMs);
    if (run.label === WIDE) return { s, e, layout: effectiveLayout("grid", cameras.length), sources: [...ids], ...fit };
    const order = [ids[run.label] as string, ...ids.filter((_, index) => index !== run.label)];
    if (withScreen) return { s, e, layout: "screen-camera", sources: [screenId, ...order], ...fit };
    return { s, e, layout: effectiveLayout(baseLayout, cameras.length), sources: order, ...fit };
  };
  return mergeScenes(runs.map(sceneOf));
}

// ---- reading and carrying scenes ----------------------------------------------------------------------------------------

/** The scene at `ms` (a boundary belongs to the scene that starts there); before the first or at/after the end it is the first or last scene. Null for an empty list. */
export function sceneAt(scenes: Scene[], ms: number): Scene | null {
  if (scenes.length === 0) return null;
  let low = 0;
  let high = scenes.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((scenes[mid] as Scene).s <= ms) low = mid;
    else high = mid - 1;
  }
  return scenes[low] as Scene;
}

/**
 * The scenes on the output timeline of an edit decision list: scenes inside a removed range disappear, the others lose
 * the removed time, neighbours that now show the same thing merge. A scene that a cut makes shorter than the dwell stays.
 */
export function remapScenes(scenes: Scene[], edl: Edl): Scene[] {
  const mapped: Scene[] = [];
  for (const scene of scenes) {
    const s = toOutput(edl, scene.s);
    const e = toOutput(edl, scene.e);
    if (e > s) mapped.push({ ...scene, s, e, sources: [...scene.sources] });
  }
  return mergeScenes(mapped);
}

// ---- manual edits over the automatic scenes -----------------------------------------------------------------------------

/** What to change for a time range. A field left out keeps what the automatic plan (or an earlier override) says. */
export interface SceneOverride {
  s: number;
  e: number;
  layout?: LayoutId;
  sources?: string[];
  fit?: Fit;
  look?: SceneLook;
}

/**
 * The automatic scenes with the overrides on top. Overrides apply in order, so a later one wins where they overlap. Scenes
 * are split at the edges of an override (clipped to the span of `auto`) and at every hard split; the result is sorted,
 * gap-free over the same span, and neighbours that show the same thing are merged (also across an override edge that
 * changes nothing), but not across a hard split.
 */
export function applyOverrides(auto: Scene[], overrides: SceneOverride[], splits: readonly number[] = []): Scene[] {
  const first = auto[0];
  const last = auto[auto.length - 1];
  if (!first || !last) return [];
  const edits = overrides
    .map((override) => ({ ...override, s: Math.max(first.s, Math.round(override.s)), e: Math.min(last.e, Math.round(override.e)) }))
    .filter((override) => override.e > override.s);
  const cuts = splits.map(Math.round).filter((at) => at > first.s && at < last.e);
  if (edits.length === 0 && cuts.length === 0) return mergeScenes(auto);
  const points = new Set<number>([first.s, last.e]);
  for (const scene of auto) points.add(scene.s);
  for (const at of cuts) points.add(at);
  for (const edit of edits) {
    points.add(edit.s);
    points.add(edit.e);
  }
  const sorted = [...points].sort((a, b) => a - b);
  const out: Scene[] = [];
  for (let index = 0; index + 1 < sorted.length; index++) {
    const s = sorted[index] as number;
    const e = sorted[index + 1] as number;
    const base = sceneAt(auto, s) as Scene;
    const scene: Scene = { s, e, layout: base.layout, sources: [...base.sources], ...(base.fit === undefined ? {} : { fit: base.fit }), ...(base.look === undefined ? {} : { look: base.look }) };
    for (const edit of edits) {
      if (edit.s > s || edit.e < e) continue;
      if (edit.layout !== undefined) scene.layout = edit.layout;
      if (edit.sources !== undefined) scene.sources = [...edit.sources];
      if (edit.fit !== undefined) scene.fit = edit.fit;
      if (edit.look !== undefined) scene.look = edit.look;
    }
    out.push(scene);
  }
  return mergeScenes(out, cuts);
}

export interface ScenePlan {
  params: SceneParams;
  /** In the order they were made: later ones win. */
  overrides: SceneOverride[];
  /** Hard split points on the project timeline (ms, sorted, unique): scenes meet there even when both sides show the same thing. */
  splits: number[];
}

export const newPlan = (params: SceneParams = DEFAULT_SCENE_PARAMS): ScenePlan => ({ params, overrides: [], splits: [] });

const sameOverride = (a: SceneOverride, b: SceneOverride): boolean =>
  a.s === b.s && a.e === b.e && a.layout === b.layout && a.fit === b.fit && a.look === b.look && (a.sources === undefined ? b.sources === undefined : b.sources !== undefined && sameSources(a.sources, b.sources));

/** An earlier override that a later one covers entirely and overwrites in every field it sets no longer matters. */
const shadowed = (earlier: SceneOverride, later: SceneOverride): boolean =>
  later.s <= earlier.s && earlier.e <= later.e && (earlier.layout === undefined || later.layout !== undefined) && (earlier.sources === undefined || later.sources !== undefined) && (earlier.fit === undefined || later.fit !== undefined) && (earlier.look === undefined || later.look !== undefined);

/** Adds an override on top of the others. Times are rounded to whole ms; an empty range changes nothing; overrides the new one fully replaces are dropped. */
export function addOverride(plan: ScenePlan, override: SceneOverride): ScenePlan {
  const next: SceneOverride = { s: Math.round(override.s), e: Math.round(override.e) };
  if (!(next.e > next.s)) return plan;
  if (override.layout !== undefined) next.layout = override.layout;
  if (override.sources !== undefined) next.sources = [...override.sources];
  if (override.fit !== undefined) next.fit = override.fit;
  if (override.look !== undefined) next.look = override.look;
  return { params: plan.params, overrides: [...plan.overrides.filter((earlier) => !shadowed(earlier, next)), next], splits: plan.splits };
}

/** Adds a hard split at `ms` (rounded); a point that is already a split changes nothing. */
export function addSplit(plan: ScenePlan, ms: number): ScenePlan {
  const at = Math.round(ms);
  if (!Number.isFinite(at) || at <= 0 || plan.splits.includes(at)) return plan;
  return { ...plan, splits: [...plan.splits, at].sort((a, b) => a - b) };
}

/** Divides the scene that contains `ms` into two that show the same thing; null when `ms` is outside the scenes or already a boundary. */
export function splitScenes(scenes: Scene[], ms: number): Scene[] | null {
  const at = Math.round(ms);
  const index = scenes.findIndex((scene) => scene.s < at && at < scene.e);
  const scene = scenes[index];
  if (!scene) return null;
  const copy = (part: Scene): Scene => ({ ...part, sources: [...part.sources] });
  return [...scenes.slice(0, index), { ...copy(scene), e: at }, { ...copy(scene), s: at }, ...scenes.slice(index + 1)];
}

/** Drops the manual changes that touch the range [s, e) and the hard splits inside it (not those at its edges), so the range is automatic again. */
export function resetRange(plan: ScenePlan, s: number, e: number): ScenePlan {
  const overrides = plan.overrides.filter((override) => !(override.s < e && override.e > s));
  const splits = plan.splits.filter((at) => !(at > s && at < e));
  return overrides.length === plan.overrides.length && splits.length === plan.splits.length ? plan : { params: plan.params, overrides, splits };
}

export function removeOverrideAt(plan: ScenePlan, index: number): ScenePlan {
  if (!Number.isInteger(index) || index < 0 || index >= plan.overrides.length) return plan;
  return { params: plan.params, overrides: plan.overrides.filter((_, at) => at !== index), splits: plan.splits };
}

export function clearOverrides(plan: ScenePlan): ScenePlan {
  return plan.overrides.length === 0 && plan.splits.length === 0 ? plan : { params: plan.params, overrides: [], splits: [] };
}

/** Changes some parameters of the automatic plan (the overrides stay). */
export function setParams(plan: ScenePlan, patch: Partial<SceneParams>): ScenePlan {
  const params = { ...plan.params, ...patch };
  return sameParams(plan.params, params) ? plan : { params, overrides: plan.overrides, splits: plan.splits };
}

/**
 * Sets the look of the whole episode: the parameter, and every manual look of a fragment is dropped (an override that set nothing else goes
 * with it), so the whole episode follows the choice. One history step.
 */
export function setLook(plan: ScenePlan, look: SceneLook): ScenePlan {
  const overrides = plan.overrides.flatMap((override): SceneOverride[] => {
    if (override.look === undefined) return [override];
    const rest: SceneOverride = { ...override };
    delete rest.look;
    return rest.layout === undefined && rest.sources === undefined && rest.fit === undefined ? [] : [rest];
  });
  if (plan.params.look === look && overrides.length === plan.overrides.length && overrides.every((override, index) => override === plan.overrides[index])) return plan;
  return { params: { ...plan.params, look }, overrides, splits: plan.splits };
}

const sameParams = (a: SceneParams, b: SceneParams): boolean =>
  a.minDwellMs === b.minDwellMs && a.hysteresisDb === b.hysteresisDb && a.hangoverMs === b.hangoverMs && a.rhythm === b.rhythm && a.layout === b.layout && a.fit === b.fit && a.look === b.look && a.fallback === b.fallback && a.screen === b.screen;

export const samePlan = (a: ScenePlan, b: ScenePlan): boolean =>
  sameParams(a.params, b.params) &&
  a.overrides.length === b.overrides.length &&
  a.overrides.every((override, index) => sameOverride(override, b.overrides[index] as SceneOverride)) &&
  a.splits.length === b.splits.length &&
  a.splits.every((at, index) => at === b.splits[index]);

// ---- history ------------------------------------------------------------------------------------------------------------

export interface PlanHistory {
  past: ScenePlan[];
  present: ScenePlan;
  future: ScenePlan[];
}

export const newPlanHistory = (present: ScenePlan = newPlan()): PlanHistory => ({ past: [], present, future: [] });

/** Makes `next` the present plan. A no-op change is not recorded. */
export function commitPlan(history: PlanHistory, next: ScenePlan): PlanHistory {
  if (samePlan(history.present, next)) return history;
  return { past: [...history.past, history.present], present: next, future: [] };
}

export function undoPlan(history: PlanHistory): PlanHistory {
  const previous = history.past[history.past.length - 1];
  if (!previous) return history;
  return { past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future] };
}

export function redoPlan(history: PlanHistory): PlanHistory {
  const next = history.future[0];
  if (!next) return history;
  return { past: [...history.past, history.present], present: next, future: history.future.slice(1) };
}

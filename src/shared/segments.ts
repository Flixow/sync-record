// A short as an ordered list of excerpts of the recording ("segments"). One segment is one concrete moment; several are a
// compilation that may play the excerpts in any order (a hook from late in the episode first, then the story). Everything
// here is pure: the time arithmetic that the model validation, the rough cut and the final render share.
//
// Times are ms on the project timeline. The order of the list is the order of playback.

import { complement, normalize, type Edl, type Range } from "./edl.js";
import { frameMs } from "./project.js";
import { mergeScenes, type Scene } from "./scenes.js";
import type { TranscriptWord } from "./transcript.js";

/** The most excerpts one short has. */
export const MAX_SEGMENTS = 6;

/** Total playback length of a list of segments, in ms. */
export const segmentsLengthMs = (segments: Range[]): number => segments.reduce((sum, segment) => sum + (segment.e - segment.s), 0);

/** The earliest start and the latest end of the segments: where the short lies in the recording. */
export function segmentsBounds(segments: Range[]): Range {
  return { s: Math.min(...segments.map((segment) => segment.s)), e: Math.max(...segments.map((segment) => segment.e)) };
}

/**
 * A stable id for a list of segments, made of lowercase letters, digits and dashes (it names the preview file and the render
 * of a saved short). One segment keeps the id a single clip always had (`clip-<start>-<end>`); a compilation gets the number
 * of its excerpts and a hash of their times and order.
 */
export function segmentsId(segments: Range[]): string {
  const [only] = segments;
  if (segments.length === 1 && only) return `clip-${Math.round(only.s)}-${Math.round(only.e)}`;
  let hash = 0x811c9dc5;
  for (const char of segments.map((segment) => `${Math.round(segment.s)}-${Math.round(segment.e)}`).join(";")) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `clip-c${segments.length}-${hash.toString(36)}`;
}

/**
 * `value` as a list of 1 to `MAX_SEGMENTS` valid ranges inside [0, durationMs], rounded to whole ms, in the order given;
 * throws `Error("invalid segments")` for anything else. A range past the end is shortened, one that then is empty is refused.
 */
export function parseSegments(value: unknown, durationMs: number): Range[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SEGMENTS) throw new Error("invalid segments");
  return value.map((item): Range => {
    const range = item as Partial<Range> | null;
    if (typeof range !== "object" || range === null || typeof range.s !== "number" || typeof range.e !== "number" || !Number.isFinite(range.s) || !Number.isFinite(range.e) || range.s < 0 || range.e <= range.s) throw new Error("invalid segments");
    const s = Math.round(range.s);
    const e = Math.min(durationMs, Math.round(range.e));
    if (e <= s) throw new Error("invalid segments");
    return { s, e };
  });
}

/**
 * The segments with the parts of the episode edit's removed ranges taken out: a segment that crosses a cut becomes two pieces
 * (still in the order of the list), one that lies inside a cut disappears.
 */
export function segmentsAfterEdl(segments: Range[], edl: Edl): Range[] {
  const removed = normalize(edl.removed);
  return segments.flatMap((segment) => complement(removed, segment.s, segment.e));
}

/** The segments on the frame grid of `fps`, in the same order; a piece shorter than half a frame is dropped. Unlike a cut of the episode, nothing is merged or sorted. */
export function snapSegments(segments: Range[], fps: number): Range[] {
  const frame = frameMs(fps);
  const out: Range[] = [];
  for (const segment of segments) {
    const s = Math.round(segment.s / frame) * frame;
    const e = Math.round(segment.e / frame) * frame;
    if (e - s >= frame / 2) out.push({ s, e });
  }
  return out;
}

/**
 * The words of the segments on the timeline of the short: the words of the first segment, then those of the second shifted to
 * follow it, and so on (each overlapping the one before by `overlapMs` when the joins are transitions). A word belongs to the segment
 * that holds its middle.
 */
export function wordsOnSegments(words: TranscriptWord[], segments: Range[], overlapMs = 0): TranscriptWord[] {
  const out: TranscriptWord[] = [];
  let offset = 0;
  for (const segment of segments) {
    for (const word of words) {
      const middle = (word.s + word.e) / 2;
      if (middle < segment.s || middle >= segment.e) continue;
      out.push({ ...word, s: word.s - segment.s + offset, e: word.e - segment.s + offset });
    }
    // a join that overlaps (a transition) starts the next excerpt that much before this one ends
    offset += segment.e - segment.s - overlapMs;
  }
  return out;
}

/**
 * The scenes of the recording on the timeline of the short: for every segment in turn, the scenes that cover it, cut to the
 * segment and moved to where the segment plays; neighbours that show the same thing are joined.
 */
export function scenesOnSegments(scenes: Scene[], segments: Range[]): Scene[] {
  const out: Scene[] = [];
  let offset = 0;
  for (const segment of segments) {
    for (const scene of scenes) {
      const s = Math.max(scene.s, segment.s);
      const e = Math.min(scene.e, segment.e);
      if (e > s) out.push({ ...scene, s: s - segment.s + offset, e: e - segment.s + offset, sources: [...scene.sources] });
    }
    offset += segment.e - segment.s;
  }
  return mergeScenes(out);
}

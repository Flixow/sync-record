// Microphones recorded at very different gain. A level track is only comparable with the others when the quiet ones are
// lifted to the level of the loudest, so voice activity, scene planning, silence detection and the mix all see them
// through the same static boost per track.

import { LEVEL_FLOOR_DB, LEVEL_FRAME_MS } from "./project.js";
import { DEFAULT_VAD, noiseFloorDb, signalFrames, type Segment } from "./vad.js";

/** Percentile of the frame levels that stands for how loud the track is when its owner talks. */
export const REFERENCE_PERCENTILE = 99;
/** A track whose loud end is not this far (dB) above its noise floor has no speech to measure. */
export const MIN_SPREAD_DB = 20;
/** A track at most this far (dB) under the loudest one is left alone. */
export const MIN_GAP_DB = 10;
/** The largest boost (dB) of one track. */
export const MAX_BOOST_DB = 48;

/**
 * A track needs at least this many frames that carry signal (2 s) before its level means anything: with fewer, the 99th percentile is
 * a single frame, and a boost computed from a couple of seconds of a late or short track would be a guess.
 */
export const MIN_SIGNAL_FRAMES = 100;

/**
 * Level of the loud end of a track in dB, or null when the track has no usable speech: too little signal (`MIN_SIGNAL_FRAMES`), or
 * silence or noise only. Only frames that carry signal count; the padding of a track that joined late or ended early is not part of it.
 */
export function referenceDb(levels: Int8Array): number | null {
  const signal = signalFrames(levels);
  if (signal.length < MIN_SIGNAL_FRAMES) return null;
  const top = noiseFloorDb(signal, REFERENCE_PERCENTILE);
  return top - noiseFloorDb(signal, DEFAULT_VAD.floorPercentile) >= MIN_SPREAD_DB ? top : null;
}

/** Static boost in dB of every track, toward the loudest one; 0 for tracks within `MIN_GAP_DB` of it. */
export function boostsDb(tracks: Int8Array[]): number[] {
  const references = tracks.map(referenceDb);
  const known = references.filter((value): value is number => value !== null);
  if (known.length === 0) return references.map(() => 0);
  const loudest = Math.max(...known);
  return references.map((reference) => {
    if (reference === null) return 0;
    const gap = loudest - reference;
    return gap < MIN_GAP_DB ? 0 : Math.min(MAX_BOOST_DB, Math.round(gap * 2) / 2);
  });
}

/** The track `boost` dB louder; frames at the floor stay there, nothing goes above 0 dBFS. */
export function boostLevels(levels: Int8Array, boost: number): Int8Array {
  if (boost <= 0) return levels;
  const out = new Int8Array(levels.length);
  for (let frame = 0; frame < levels.length; frame++) {
    const level = levels[frame] as number;
    out[frame] = level <= LEVEL_FLOOR_DB ? level : Math.min(0, Math.round(level + boost));
  }
  return out;
}

/**
 * A speech segment of a lifted track must reach within this many dB of the track's loud end (see `dropNoiseSegments`).
 * The lift makes the noise of a quiet microphone as loud as the speech of the others, and the margin over the noise floor
 * alone then lets the louder bursts of that noise through.
 */
export const NOISE_GUARD_DB = 10;

/** ...and its loud and quiet frames (90th and 10th percentile) are less than this far (dB) apart: noise is flat, speech rises and falls with the syllables. */
export const NOISE_FLAT_DB = 6;

/**
 * Drops the segments of a lifted track that are noise, not speech: a segment that is both quiet (its loud part, the 90th percentile of its
 * frames, stays more than `NOISE_GUARD_DB` under the loud end of the track, `reference` from `referenceDb`) and flat (see `NOISE_FLAT_DB`)
 * is never sent to the speech engine, which would write words for it. A quiet segment that rises and falls is kept: it is a soft word,
 * not noise. `levels` is the lifted level track the segments were found in.
 */
export function dropNoiseSegments(segments: Segment[], levels: Int8Array, reference: number): Segment[] {
  return segments.filter((segment) => {
    // the segment is padded on both sides by the voice detection: the padding is the floor, not part of what is judged
    const from = Math.max(0, Math.ceil((segment.startMs + DEFAULT_VAD.padMs) / LEVEL_FRAME_MS));
    const to = Math.min(levels.length, Math.floor((segment.endMs - DEFAULT_VAD.padMs) / LEVEL_FRAME_MS));
    if (to <= from) return false;
    const frames = levels.subarray(from, to);
    const loud = noiseFloorDb(frames, 90);
    return loud >= reference - NOISE_GUARD_DB || loud - noiseFloorDb(frames, 10) >= NOISE_FLAT_DB;
  });
}

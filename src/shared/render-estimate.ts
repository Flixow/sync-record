// The time a render takes, from what it renders. Measured on the server (S-1025, "Shorty: badanie wygody"): with the recordings read from the
// place of the short, a render takes about 0.6 s of work per second of short on 4 cores wherever the short lies in the episode; the
// slow push-in adds about a quarter, joins that overlap excerpts (crossfade, slide) about half again; loudness and writing the file are a few seconds.
// The server multiplies by `calibration`, the ratio of the measured time to this estimate over the last renders of this server, so the estimate follows the machine.

import type { JoinTransition } from "./effects.js";

export interface RenderEstimateInput {
  /** The length of the program the render makes, ms (the excerpts, less overlaps; without the end card). */
  programMs: number;
  /** The excerpts of a compilation; 1 for a single stretch. */
  excerpts: number;
  /** False for an audio-only preset. */
  video: boolean;
  pushIn: boolean;
  transitions: JoinTransition;
  progressBar: boolean;
  endCard: boolean;
}

/** Fixed part of a video render: the loudness pass, the start of ffmpeg, the file. */
const VIDEO_BASE_S = 3;
const AUDIO_BASE_S = 2;

/** Expected wall time of a render job, ms. `calibration` is 1 until the server has measured renders of its own. */
export function estimateRenderMs(input: RenderEstimateInput, calibration = 1): number {
  const seconds = input.programMs / 1000 + (input.endCard && input.video ? 1.5 : 0);
  const joins = input.excerpts > 1 && input.transitions !== "cut";
  const perSecond = input.video ? 0.6 + (input.pushIn ? 0.25 : 0) + (joins ? 0.5 : 0) : 0.05;
  const base = input.video ? VIDEO_BASE_S : AUDIO_BASE_S;
  return Math.round((base + seconds * perSecond) * 1000 * Math.min(8, Math.max(0.25, calibration)));
}

/** Expected wall time of preparing the editing copies of an episode (the conform job): 92 s measured for 7 minutes with two cameras. */
export const estimateConformMs = (durationMs: number): number => Math.round(Math.max(5000, durationMs * 0.22));

/** What the page says about a time left: a number of seconds rounded to 5 (not less than 5), or "few" under 8 s, so the number does not jump about. */
export type RoundedEta = { kind: "few" } | { kind: "about"; seconds: number };

export function roundEta(ms: number): RoundedEta {
  if (ms < 8000) return { kind: "few" };
  return { kind: "about", seconds: Math.max(5, Math.round(ms / 5000) * 5) };
}

/** The estimate before a click and the start time of a queued job round the same way but never say "a few seconds": at least 5 s. */
export const roundEstimate = (ms: number): number => Math.max(5, Math.round(ms / 5000) * 5);

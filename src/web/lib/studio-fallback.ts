// What the studio gives up, and in which order, when the computer cannot carry it (ADR 0001, D17). Pure: the controller feeds it one
// load sample a second and acts on the level it answers; the plain camera recording is never one of the levels.

import type { StudioFallback, StudioFallbackLevel, StudioFallbackReason } from "../../shared/protocol.js";

/** `full`: studio in the call and in the recording. Then, in the order of giving up: recording at a lower frame rate, recording stopped, studio in the call off. */
export type StudioLevel = "full" | StudioFallbackLevel;
const ORDER: readonly StudioLevel[] = ["full", "recording-reduced", "recording-off", "call-off"];

/** One reading of the studio pipeline over about a second. */
export interface LoadSample {
  /** Time of the reading, ms (any monotonic clock). */
  atMs: number;
  /** Share of the second the cut-out and drawing worker was busy (0 to 1 and above: more than 1 means frames were waiting). */
  workerBusy: number;
  /** Share of the frames the camera delivered that the worker could not process in time (0 to 1). */
  dropped: number;
  /** Share of the second the page's main thread was blocked by long tasks (0 to 1). */
  mainBusy: number;
}

export const THRESHOLDS = {
  /** A sample is "overloaded" when the worker is this busy, ... */
  workerBusy: 0.85,
  /** ... or this many camera frames are lost, ... */
  dropped: 0.25,
  /** ... or the main thread is blocked this much. */
  mainBusy: 0.6,
  /** A sample is "calm" below these (a gap between the two keeps the level from flapping). */
  calmWorkerBusy: 0.55,
  calmDropped: 0.05,
  calmMainBusy: 0.3,
  /** Overloaded for this long (ms) without a calm sample: one step down. */
  overloadMs: 4000,
  /** Calm for this long (ms): one step back up, but never out of `call-off` (that needs a deliberate retry: the pipeline is not running there). */
  calmMs: 60_000,
  /** After any step, the next one waits this long (ms) so the effect of the last one shows in the samples. */
  settleMs: 5000,
} as const;

/** The frame rate of the studio recording at each level; 0 means no studio recording. */
export const RECORDING_FPS: Record<StudioLevel, number> = { full: 30, "recording-reduced": 15, "recording-off": 0, "call-off": 0 };

export interface FallbackState {
  level: StudioLevel;
  /** Why the level is below `full`; null at `full`. */
  reason: StudioFallbackReason | null;
  /** Since when the samples have been overloaded without interruption; null when the last sample was not. */
  overSinceMs: number | null;
  /** Since when the samples have been calm without interruption; null when the last sample was not. */
  calmSinceMs: number | null;
  /** When the level last changed. */
  changedAtMs: number;
}

export function initialFallback(atMs = 0): FallbackState {
  return { level: "full", reason: null, overSinceMs: null, calmSinceMs: null, changedAtMs: atMs };
}

const isOverloaded = (s: LoadSample): boolean => s.workerBusy >= THRESHOLDS.workerBusy || s.dropped >= THRESHOLDS.dropped || s.mainBusy >= THRESHOLDS.mainBusy;
const isCalm = (s: LoadSample): boolean => s.workerBusy < THRESHOLDS.calmWorkerBusy && s.dropped < THRESHOLDS.calmDropped && s.mainBusy < THRESHOLDS.calmMainBusy;

function moved(state: FallbackState, level: StudioLevel, reason: StudioFallbackReason | null, atMs: number): FallbackState {
  return { level, reason, overSinceMs: null, calmSinceMs: null, changedAtMs: atMs };
}

/** One load sample. The level only changes by one step at a time, and never twice within `settleMs`. */
export function onSample(state: FallbackState, sample: LoadSample): FallbackState {
  if (state.level === "call-off") return state; // the pipeline is off: no samples mean anything until a retry
  const next: FallbackState = {
    ...state,
    overSinceMs: isOverloaded(sample) ? (state.overSinceMs ?? sample.atMs) : null,
    calmSinceMs: isCalm(sample) ? (state.calmSinceMs ?? sample.atMs) : null,
  };
  const settled = sample.atMs - state.changedAtMs >= THRESHOLDS.settleMs;
  const index = ORDER.indexOf(state.level);
  if (settled && next.overSinceMs !== null && sample.atMs - next.overSinceMs >= THRESHOLDS.overloadMs) {
    return moved(next, ORDER[index + 1] ?? "call-off", "overload", sample.atMs);
  }
  if (settled && state.level !== "full" && next.calmSinceMs !== null && sample.atMs - next.calmSinceMs >= THRESHOLDS.calmMs) {
    const up = ORDER[index - 1] ?? "full";
    return moved(next, up, up === "full" ? null : next.reason, sample.atMs);
  }
  return next;
}

/** A fault that ends the pipeline itself (the model did not load, the drawing surface is lost, the browser lacks a feature): everything of the studio is off at once. */
export function onFault(state: FallbackState, reason: StudioFallbackReason, atMs: number): FallbackState {
  if (state.level === "call-off" && state.reason === reason) return state;
  return moved(state, "call-off", reason, atMs);
}

/** The participant pressed "try again" (or changed the studio or the camera): a fresh start. */
export function onRetry(atMs: number): FallbackState {
  return initialFallback(atMs);
}

/** What goes to the collector and the roster: nothing at `full`. */
export function toReport(state: FallbackState): StudioFallback | null {
  return state.level === "full" || state.reason === null ? null : { level: state.level, reason: state.reason };
}

/** Whether the studio is shown in the call at this level. */
export const studioInCall = (level: StudioLevel): boolean => level !== "call-off";
/** Whether a studio recording may run at this level, and its frame rate. */
export const studioRecordingFps = (level: StudioLevel): number => RECORDING_FPS[level];

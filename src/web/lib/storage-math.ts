// Pure helpers for the storage check. The bitrates are what the recorder asks the encoder for; the live check measures what it gets.
//
// The free space here is never the disk: it is what `navigator.storage.estimate()` reports for this app's origin (quota minus usage),
// the share of storage the browser lets SyncRecord use. Chrome derives it from the disk size in a normal window and from memory in a
// private one, and newer Chrome reports a fixed figure above the usage instead of the real limit.

import type { TrackKind } from "../../shared/protocol.js";
import { formatNumber } from "./number.js";

export const BITRATE_BPS: Record<TrackKind, number> = {
  audio: 128_000,
  camera: 2_500_000,
  screen: 3_000_000,
  studio: 2_500_000,
};

/** The episode length the setup check plans for. Recording itself has no limit. */
export const PLANNED_HOURS = 2;

/** While recording: fewer minutes than this at the measured rate is a warning, fewer than the critical ones an alarm. */
export const LIVE_LOW_MINUTES = 30;
export const LIVE_CRITICAL_MINUTES = 10;

/** A recorder's own measurement counts once it ran this long (s); before, its requested bitrate stands in. */
export const MEASURE_AFTER_SECONDS = 20;

export type StorageLevel = "ok" | "low" | "critical";

export function bytesPerSecond(kinds: readonly TrackKind[]): number {
  return kinds.reduce((sum, kind) => sum + BITRATE_BPS[kind] / 8, 0);
}

export function plannedBytes(kinds: readonly TrackKind[], hours = PLANNED_HOURS): number {
  return bytesPerSecond(kinds) * hours * 3600;
}

/** Whole minutes of recording that `freeBytes` holds at `rate` bytes per second; Infinity when nothing is written. */
export function minutesAt(freeBytes: number, rate: number): number {
  return rate > 0 ? Math.floor(freeBytes / rate / 60) : Infinity;
}

export function minutesLeft(freeBytes: number, kinds: readonly TrackKind[]): number {
  return minutesAt(freeBytes, bytesPerSecond(kinds));
}

/** What one running recorder wrote so far: all its bytes (also those already uploaded and removed) over the seconds since it started. */
export interface RecorderSample {
  kind: TrackKind;
  bytes: number;
  seconds: number;
}

/**
 * Bytes per second the running recorders write. A recorder that ran `MEASURE_AFTER_SECONDS` counts with what it actually wrote: the
 * encoder seldom reaches the requested bitrate (a still camera or a quiet screen writes a fraction of it). A younger one counts with
 * its requested bitrate.
 */
export function recordingRate(samples: readonly RecorderSample[]): number {
  return samples.reduce((sum, sample) => sum + (sample.seconds >= MEASURE_AFTER_SECONDS ? sample.bytes / sample.seconds : BITRATE_BPS[sample.kind] / 8), 0);
}

/**
 * The live check: minutes of recording the browser storage still holds at the measured rate if the upload stopped now (uploaded
 * parts are removed from the browser, so while the upload keeps up the free space does not shrink). Never a reason to stop recording.
 */
export function liveStorageLevel(freeBytes: number, rate: number): StorageLevel {
  const minutes = minutesAt(freeBytes, rate);
  if (minutes < LIVE_CRITICAL_MINUTES) return "critical";
  if (minutes < LIVE_LOW_MINUTES) return "low";
  return "ok";
}

/**
 * The setup check, before recording: "critical" under `LIVE_CRITICAL_MINUTES` at the requested bitrates; "low" when the planned
 * episode (plus 10 % headroom) would not fit if nothing uploaded during it; otherwise "ok". Never a reason to block recording.
 */
export function storageLevel(freeBytes: number, kinds: readonly TrackKind[]): StorageLevel {
  if (minutesLeft(freeBytes, kinds) < LIVE_CRITICAL_MINUTES) return "critical";
  if (freeBytes < plannedBytes(kinds) * 1.1) return "low";
  return "ok";
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${formatNumber(value, value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

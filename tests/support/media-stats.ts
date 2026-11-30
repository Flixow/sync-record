// Frame statistics of a recorded video file, from ffprobe: how many frames, at which rate, and where the camera or the studio stopped delivering.

import { execFileSync } from "node:child_process";

export interface Intervals {
  frames: number;
  fps: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  /** Frames the camera should have delivered at the median rate and did not (gaps longer than 1.5 x the median count their missing frames). */
  missing: number;
  durationSec: number;
  /** Gaps between two frames of at least `GAP_REPORT_MS`: where (seconds into the file) and how long (ms). */
  gaps: { atSec: number; ms: number }[];
}

/** A gap of this length is listed with its place; the editor reports a missing studio picture from this long (NOTICE_MIN_MS in src/shared/studio-scene.ts). */
export const GAP_REPORT_MS = 500;

/** Presentation times of the frames of the first video stream of a file, in seconds, ascending. */
export function frameTimes(file: string): number[] {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", file], { maxBuffer: 64 * 1024 * 1024 }).toString();
  return out.split("\n").filter(Boolean).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
}

/** Frame timestamps of the video stream of a file, as intervals. */
export function intervals(file: string): Intervals {
  const times = frameTimes(file);
  const gaps = times.slice(1).map((time, index) => (time - times[index]!) * 1000);
  const sorted = [...gaps].sort((a, b) => a - b);
  const at = (share: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
  const median = at(0.5);
  const missing = gaps.reduce((sum, gap) => sum + (gap > median * 1.5 ? Math.round(gap / median) - 1 : 0), 0);
  const durationSec = times.length > 1 ? times[times.length - 1]! - times[0]! : 0;
  const long = gaps.flatMap((ms, index) => (ms >= GAP_REPORT_MS ? [{ atSec: round(times[index]!, 3), ms: Math.round(ms) }] : []));
  return { frames: times.length, fps: durationSec > 0 ? (times.length - 1) / durationSec : 0, medianMs: median, p95Ms: at(0.95), maxMs: sorted[sorted.length - 1] ?? 0, missing, durationSec, gaps: long };
}

export function round(value: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// Where a render reads its inputs. A short is a few seconds of a long recording: instead of decoding every camera and every audio
// track from the start of the episode up to the short, each input is opened with `-ss` right before the short and every time that is
// written on the project timeline is moved to the window's own timeline (`originMs` is zero there). Pieces that follow each other
// in time share a window; a compilation that jumps around the episode gets a window per jump, and the number of decoders that are open
// at once stays bounded. Pure functions; render.ts wires the inputs, render-layout.ts and audioProgramGraph shift the graph.
//
// What is NOT seeked, and stays as it was: a render that starts at the beginning of the episode (the window starts below
// MIN_SEEK_MS: the graph is the one of a full read, text for text), the cameras that a scene shows in the studio look (their segments
// are laid over the whole camera timeline), and the extra inputs of the audio cleanup (derived from the full tracks).

import type { Range } from "../../shared/edl.js";
import { frameMs } from "../../shared/project.js";
import type { ProjectSource } from "../../shared/project.js";
import type { SeekedInput } from "./conform.js";

/** Pieces of one window are at most this far apart (ms): a gap longer than that is cheaper to skip than to decode. */
export const WINDOW_GAP_MS = 10_000;
/** A window that starts earlier than this is read from the start of the recording: the decode it saves is not worth a seek. */
export const MIN_SEEK_MS = 5000;
/** Video decoders open at once (windows times cameras): a 1080p VP9 decoder holds its reference frames, and the collector has 4 GiB for everything. */
export const MAX_VIDEO_DECODERS = 8;
/** Windows of one render, whatever the number of cameras. */
export const MAX_WINDOWS = 6;

/** The pieces `kept[first .. first + count)` read from one opening of each input; `originMs` 0: from the start of the recording, no seek. */
export interface SeekWindow {
  first: number;
  count: number;
  /** Project time of the start of the window's inputs (a whole number of frames), ms. */
  originMs: number;
  /** Project time where the window's last piece ends, ms. */
  endMs: number;
}

const spanOf = (window: SeekWindow, kept: Range[]): Range => {
  const pieces = kept.slice(window.first, window.first + window.count);
  return { s: Math.min(...pieces.map((piece) => piece.s)), e: Math.max(...pieces.map((piece) => piece.e)) };
};

/**
 * The windows of a render: consecutive pieces of `kept` (in playing order) that go forward in time with a gap of at most
 * WINDOW_GAP_MS share a window. When the windows times `cameras` would open more than MAX_VIDEO_DECODERS (or there are more than
 * MAX_WINDOWS), the neighbours with the smallest gap are merged, whatever their order. The pieces are expected on the frame grid of `fps`.
 */
export function planWindows(kept: Range[], fps: number, cameras = 0): SeekWindow[] {
  const frame = frameMs(fps);
  const groups: { first: number; count: number }[] = [];
  kept.forEach((piece, index) => {
    const previous = kept[index - 1];
    const last = groups[groups.length - 1];
    if (last && previous && piece.s >= previous.e && piece.s - previous.e <= WINDOW_GAP_MS) last.count += 1;
    else groups.push({ first: index, count: 1 });
  });
  const limit = Math.max(1, Math.min(MAX_WINDOWS, Math.floor(MAX_VIDEO_DECODERS / Math.max(1, cameras))));
  const gapBetween = (a: { first: number; count: number }, b: { first: number; count: number }): number => {
    const x = spanOf({ ...a, originMs: 0, endMs: 0 }, kept);
    const y = spanOf({ ...b, originMs: 0, endMs: 0 }, kept);
    return Math.max(0, y.s - x.e, x.s - y.e);
  };
  while (groups.length > limit) {
    let best = 0;
    let bestGap = Infinity;
    for (let i = 0; i + 1 < groups.length; i++) {
      const gap = gapBetween(groups[i] as { first: number; count: number }, groups[i + 1] as { first: number; count: number });
      if (gap < bestGap) {
        bestGap = gap;
        best = i;
      }
    }
    const [a, b] = [groups[best] as { first: number; count: number }, groups[best + 1] as { first: number; count: number }];
    groups.splice(best, 2, { first: a.first, count: a.count + b.count });
  }
  return groups.map((group) => {
    const span = spanOf({ ...group, originMs: 0, endMs: 0 }, kept);
    const origin = Math.round(span.s / frame) * frame;
    return { ...group, originMs: origin < MIN_SEEK_MS ? 0 : origin, endMs: span.e };
  });
}

/** True when the plan changes nothing: one window read from the start of the recording. */
export const isFullRead = (windows: SeekWindow[]): boolean => windows.length === 1 && (windows[0] as SeekWindow).originMs === 0;

/**
 * Where a video source is opened for a window and the offset left on the window's timeline. A frame of the source at `t` plays at
 * `offsetMs + t / rate` on the project timeline, so the window start is `(originMs - offsetMs) * rate` into the source; a source that
 * starts after the window start is not seeked, and its late start stays as an offset (black frames in front).
 */
export function sourceSeek(source: Pick<ProjectSource, "rate" | "offsetMs">, originMs: number): SeekedInput {
  if (originMs <= 0) return { sourceSec: 0, offsetMs: source.offsetMs };
  const sourceSec = Math.max(0, Math.round(((originMs - source.offsetMs) * source.rate) / 1000 * 1e6) / 1e6);
  if (sourceSec === 0) return { sourceSec: 0, offsetMs: Math.max(0, source.offsetMs - originMs) };
  return { sourceSec, offsetMs: 0 };
}

const fixed = (value: number): string => value.toFixed(6);

/**
 * The ffmpeg options before the `-i` of a video input of a window. `-noaccurate_seek` keeps the frames from the key frame on (with
 * timestamps before zero), so the frame that is on screen at the window start is there even when it is older than the window; the
 * filter chain throws the others away (`videoTimelineFilter`). `-t` ends the read just after the window.
 */
export function videoInputArgs(source: Pick<ProjectSource, "rate" | "offsetMs">, window: SeekWindow): string[] {
  if (window.originMs <= 0) return [];
  const seek = sourceSeek(source, window.originMs);
  const args = seek.sourceSec > 0 ? ["-ss", fixed(seek.sourceSec), "-noaccurate_seek"] : [];
  return [...args, "-t", fixed(((window.endMs - window.originMs) * source.rate) / 1000 + 2)];
}

/** The options before the `-i` of a conformed audio track (project timeline, 0 offset) for a window; frame-exact seek, so nothing to keep before it. */
export function audioInputArgs(window: SeekWindow): string[] {
  if (window.originMs <= 0) return [];
  return ["-ss", fixed(window.originMs / 1000), "-t", fixed((window.endMs - window.originMs) / 1000 + 0.5)];
}

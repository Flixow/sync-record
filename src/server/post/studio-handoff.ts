// The hand-off of the full edit of a short (the studio render, docs/shorts.md "The full edit"): the JSON file, contract version 1,
// that the renderer reads together with one picture-and-sound file per segment. Pure functions; nothing here imports the renderer, and the
// renderer is not a dependency of this package (it lives in the SyncHQStudio repository and is reached through the file and a command).
//
// Times are ms on the PROJECT timeline (the words, the segments); each segment's media file starts at the segment's in point, so its
// `mediaOffsetMs` is minus that point. The segments are the approved short's excerpts after the episode edit, on the 30 fps grid the
// composition uses (it has no other).

import type { ClipProject } from "../../shared/clips.js";
import { TRANSITION_MS, type JoinTransition } from "../../shared/effects.js";
import type { Edl, Range } from "../../shared/edl.js";
import { parseSegments, segmentsAfterEdl, snapSegments } from "../../shared/segments.js";
import type { TranscriptWord } from "../../shared/transcript.js";
import { JobFailure } from "./jobs.js";

/** The frame rate of the composition. A project recorded at another rate is conformed to this one by the media step. */
export const STUDIO_FPS = 30;
/** The picture of the media files: the composition's canvas. */
export const STUDIO_CANVAS = { width: 1080, height: 1920 } as const;
/** The composition takes at most this many segments (an episode edit inside an excerpt adds one per cut). */
export const STUDIO_MAX_SEGMENTS = 6;

export type StudioCaptionStyle = "pop" | "karaoke";
export type StudioTransition = "cut" | "crossfade" | "whip";

export interface StudioBrand {
  name: string;
  callToAction: string;
  accent: string;
  background: string;
}

/** The effect switches of the composition. */
export interface StudioEffects {
  hookCard: boolean;
  pushIn: boolean;
  progressBar: boolean;
  endCard: boolean;
}

export interface StudioHandoff {
  version: 1;
  fps: 30;
  title: string;
  hook?: string;
  segments: { media: string; s: number; e: number; mediaOffsetMs: number; focusX: number }[];
  words: { t: string; s: number; e: number; pid?: string; src?: string }[];
  captionStyle: StudioCaptionStyle;
  transition: { kind: StudioTransition; durationMs: number };
  effects: StudioEffects;
  card3d: boolean;
  brand: StudioBrand;
}

/**
 * The choices stored with an approved short, as far as they are there. A field the short does not carry is absent here and falls back
 * to the full edit's default in `studioOptions`: the stored data is read, never assumed.
 */
export interface StoredShortOptions {
  /** A caption style id of SyncRecord (`clean`, `bold-box`, `karaoke-pop`, `minimal`, `pop`) or `off`. */
  captionStyle?: string;
  effects?: { hook?: boolean; transitions?: JoinTransition; pushIn?: boolean; progressBar?: boolean; endCard?: boolean };
}

/** What the full edit is made with: the choices of the short, mapped to the composition's, and the 3D card switch. */
export interface StudioOptions {
  captionStyle: StudioCaptionStyle;
  /** Captions switched off on the short: no words go to the renderer, so none are drawn. */
  captionsOff: boolean;
  transition: { kind: StudioTransition; durationMs: number };
  effects: StudioEffects;
  card3d: boolean;
}

/**
 * Caption presets of SyncRecord to the two of the composition. The composition has a word-pop style and a karaoke sweep: the preset whose
 * spoken word is highlighted while the line stays (`karaoke-pop`) maps to the sweep; every other one (`clean`, `bold-box`, `minimal`, `pop`,
 * an id this version does not know) maps to the pop. The line breaks and the fonts are the composition's own, not the preset's.
 */
export function mapCaptionStyle(id: string | undefined): StudioCaptionStyle {
  return id === "karaoke-pop" ? "karaoke" : "pop";
}

/** Join transitions of the ffmpeg render to the composition's: `slide` is the whip pan. The length is the nominal one of the ffmpeg render. */
export function mapTransition(kind: JoinTransition | undefined): { kind: StudioTransition; durationMs: number } {
  if (kind === "crossfade") return { kind: "crossfade", durationMs: TRANSITION_MS.crossfade };
  if (kind === "slide") return { kind: "whip", durationMs: TRANSITION_MS.slide };
  return { kind: "cut", durationMs: 400 };
}

const bool = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);

/** The stored choices of a clip: the fields `captionStyle` and `effects`, when the short carries them (older shorts do not). */
export function storedOptionsOf(clip: ClipProject): StoredShortOptions {
  const raw = clip as unknown as Record<string, unknown>;
  const out: StoredShortOptions = {};
  if (typeof raw.captionStyle === "string") out.captionStyle = raw.captionStyle;
  if (typeof raw.effects === "object" && raw.effects !== null && !Array.isArray(raw.effects)) {
    const e = raw.effects as Record<string, unknown>;
    const effects: NonNullable<StoredShortOptions["effects"]> = {};
    if (typeof e.hook === "boolean") effects.hook = e.hook;
    if (e.transitions === "cut" || e.transitions === "crossfade" || e.transitions === "slide") effects.transitions = e.transitions;
    for (const key of ["pushIn", "progressBar", "endCard"] as const) if (typeof e[key] === "boolean") effects[key] = e[key];
    out.effects = effects;
  }
  return out;
}

/**
 * The options of one full edit. Defaults where the short stores nothing: every effect of the composition on (the full edit exists to have
 * them; the 3D card is part of the end card), the cut at the joins, the pop captions. `card3d` is the switch of the request: true unless
 * the request says false.
 */
export function studioOptions(stored: StoredShortOptions, card3d: boolean | undefined): StudioOptions {
  const effects = stored.effects ?? {};
  const endCard = bool(effects.endCard, true);
  return {
    captionStyle: mapCaptionStyle(stored.captionStyle),
    captionsOff: stored.captionStyle === "off",
    transition: mapTransition(effects.transitions),
    effects: { hookCard: bool(effects.hook, true), pushIn: bool(effects.pushIn, true), progressBar: bool(effects.progressBar, true), endCard },
    // the 3D card is the end card's: with no end card there is nothing to put it on
    card3d: endCard && card3d !== false,
  };
}

/** A time to 3 decimals: the grid of 30 fps has 33.333.. ms frames, and the in point and its offset must cancel exactly. */
const ms3 = (value: number): number => Math.round(value * 1000) / 1000;

/** The words whose middle lies in one of the segments (the rule of `wordsOnSegments`): the only words the renderer needs. */
export function wordsInside(words: TranscriptWord[], segments: Range[]): TranscriptWord[] {
  return words.filter((word) => {
    const middle = (word.s + word.e) / 2;
    return segments.some((segment) => middle >= segment.s && middle < segment.e);
  });
}

/** The media file of segment `index`: a name inside the job's `media` directory (the composition resolves `segments[].media` against the media directory it is given). */
export const segmentMediaFile = (index: number): string => `segment-${index + 1}.mp4`;

export interface HandoffInput {
  clip: Pick<ClipProject, "name" | "hook">;
  /** The segments after the episode edit, on the frame grid of `STUDIO_FPS`, in playing order. */
  kept: Range[];
  words: TranscriptWord[];
  options: StudioOptions;
  brand: StudioBrand;
}

/** The hand-off JSON of one short. Throws a `JobFailure` for a short the composition cannot take. */
export function buildHandoff(input: HandoffInput): StudioHandoff {
  const { kept, clip, options } = input;
  if (kept.length === 0) throw new JobFailure("everything_removed", "everything of this short was cut out of the episode");
  if (kept.length > STUDIO_MAX_SEGMENTS) {
    throw new JobFailure("too_many_segments", `the episode edit splits this short into ${kept.length} pieces; the full edit takes at most ${STUDIO_MAX_SEGMENTS}. Use the simple render, or remove fewer cuts inside the excerpts.`);
  }
  const hook = clip.hook?.trim().slice(0, 160);
  const handoff: StudioHandoff = {
    version: 1,
    fps: STUDIO_FPS,
    title: clip.name.trim().slice(0, 120) || "Short",
    ...(hook ? { hook } : {}),
    segments: kept.map((range, index) => ({ media: segmentMediaFile(index), s: ms3(range.s), e: ms3(range.e), mediaOffsetMs: -ms3(range.s), focusX: 0.5 })),
    words: options.captionsOff ? [] : wordsInside(input.words, kept).map((word) => ({ t: word.t, s: word.s, e: word.e, ...(word.pid ? { pid: word.pid } : {}), ...(word.src ? { src: word.src } : {}) })),
    captionStyle: options.captionStyle,
    transition: options.transition,
    effects: options.effects,
    card3d: options.card3d,
    brand: input.brand,
  };
  return handoff;
}

/**
 * The excerpts of a short as the composition plays them: the compilation's segments (a single moment is one), the episode edit's cuts taken
 * out so that a segment never crosses a removed range (a cut inside an excerpt makes two segments, in order), on the 30 fps grid whatever
 * the frame rate of the project.
 */
export function studioSegments(clip: Pick<ClipProject, "s" | "e" | "segments">, edl: Edl, durationMs: number): Range[] {
  const parts = clip.segments !== undefined && clip.segments.length > 0 ? clip.segments : [{ s: clip.s, e: clip.e }];
  return snapSegments(segmentsAfterEdl(parseSegments(parts, durationMs), edl), STUDIO_FPS);
}

// The logic of the shorts board that needs no DOM: the four named styles over the effect flags, the format choices, the filters, the move of
// one edge of a fragment to a transcript word, what the preview is asked to draw, and the plural forms the board's messages need.

import { snapToWord, type ClipProject } from "../../shared/clips.js";
import type { Range } from "../../shared/edl.js";
import { cleanHookText, effectsOfShort, hookTextOf, styleOf, type CaptionPosition, type ShortStyle } from "../../shared/effects.js";
import type { TranscriptWord } from "../../shared/transcript.js";
import { NO_PREVIEW_EFFECTS, type PreviewEffects } from "../views/caption-overlay.js";
import type { ClipRequest } from "../views/stage.js";
import { AUDIO_CLIP_PRESET, CLIP_PRESET, captionStyleOf, isVideoShort, type ShortState } from "./shorts-model.js";

// ---- the named styles -----------------------------------------------------------------------------------------------------

type StyleFlags = Pick<ShortStyle, "hookCard" | "transitions" | "pushIn" | "progressBar" | "endCard">;

export type StyleId = "none" | "clean" | "dynamic" | "endcard";

/** The four named styles over the effect flags: what a tile switches, and what "Custom" means (flags that match none of them). */
export const STYLE_DEFS: readonly { id: StyleId; flags: StyleFlags }[] = [
  { id: "none", flags: { hookCard: false, transitions: "cut", pushIn: false, progressBar: false, endCard: false } },
  { id: "clean", flags: { hookCard: true, transitions: "cut", pushIn: false, progressBar: false, endCard: false } },
  { id: "dynamic", flags: { hookCard: true, transitions: "slide", pushIn: true, progressBar: true, endCard: false } },
  { id: "endcard", flags: { hookCard: true, transitions: "crossfade", pushIn: true, progressBar: true, endCard: true } },
];

/** The named style whose flags the short has, or null ("custom"). A short of one stretch has no joins, so its `transitions` is not compared. */
export function styleIdOf(style: ShortStyle, several: boolean): StyleId | null {
  const found = STYLE_DEFS.find(({ flags }) => flags.hookCard === style.hookCard && flags.pushIn === style.pushIn && flags.progressBar === style.progressBar && flags.endCard === style.endCard && (!several || flags.transitions === style.transitions));
  return found?.id ?? null;
}

/** The value without one optional field (a copy; the field is absent, not undefined, so it is not sent). */
export function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy: Partial<T> = { ...value };
  delete copy[key];
  return copy as Omit<T, K>;
}

/** A style with an option dropped that no longer applies: the end card's line goes with the end card. */
export function normalizeStyle(style: ShortStyle): ShortStyle {
  return style.endCard || style.endLine === undefined ? style : without(style, "endLine");
}

/** The style with the flags of a named style; the caption preset and the new options stay. */
export function withStyle(style: ShortStyle, id: StyleId): ShortStyle {
  const def = STYLE_DEFS.find((item) => item.id === id);
  return def ? normalizeStyle({ ...style, ...def.flags }) : style;
}

// ---- the other choices ------------------------------------------------------------------------------------------------------

/** The highlight colours the board offers (the first is what the caption styles use when none is chosen). */
export const ACCENTS: readonly { value: string; id: "yellow" | "white" | "blue" | "green" }[] = [
  { value: "#FFE14D", id: "yellow" },
  { value: "#FFFFFF", id: "white" },
  { value: "#60A5FA", id: "blue" },
  { value: "#4ADE80", id: "green" },
];
export const DEFAULT_ACCENT = "#FFE14D";

export const CAPTION_POSITION_CHOICES: readonly (CaptionPosition | null)[] = [null, "top", "center", "bottom"];
export const HOOK_SECONDS_CHOICES = [2, 3, 4] as const;

export type FormatId = "vertical" | "square" | "audio";
export const FORMATS: readonly { id: FormatId; preset: string; video: boolean }[] = [
  { id: "vertical", preset: CLIP_PRESET, video: true },
  { id: "square", preset: "square-1080p30", video: true },
  { id: "audio", preset: AUDIO_CLIP_PRESET, video: false },
];

// ---- the list ---------------------------------------------------------------------------------------------------------------

/** The four filters of the list; "work" is every approved short that has no finished file yet (the "Approved" filter). */
export type Filter = "all" | "proposal" | "work" | "done";
export const FILTERS: readonly Filter[] = ["all", "proposal", "work", "done"];

export const groupOf = (state: ShortState | "proposal"): Exclude<Filter, "all"> => (state === "proposal" ? "proposal" : state === "done" ? "done" : "work");
export const inFilter = (state: ShortState | "proposal", filter: Filter): boolean => filter === "all" || groupOf(state) === filter;

export function countsOf(states: readonly (ShortState | "proposal")[]): Record<Filter, number> {
  const counts: Record<Filter, number> = { all: states.length, proposal: 0, work: 0, done: 0 };
  for (const state of states) counts[groupOf(state)] += 1;
  return counts;
}

/** The form of a counted noun: Polish has three ("1 short", "2 shorty", "5 shortów"), English two ("few" is the plural). */
export function pluralForm(lang: "en" | "pl", count: number): "one" | "few" | "many" {
  if (count === 1) return "one";
  if (lang === "en") return "many";
  const last = count % 10;
  const lastTwo = count % 100;
  return last >= 2 && last <= 4 && (lastTwo < 10 || lastTwo >= 20) ? "few" : "many";
}

// ---- moving the edge of a fragment to a transcript word ----------------------------------------------------------------------

/** The shortest a fragment may be after its edge was moved, ms. */
export const MIN_FRAGMENT_MS = 2000;

export type EdgeRefusal = "no_words" | "start_late" | "end_early" | "overlap";

export type EdgeMove = { ok: true; fragments: Range[]; index: number; changed: boolean } | { ok: false; reason: EdgeRefusal };

/** The fragment that is nearest to a moment: the one that holds it, else the one with the least distance (the first on a tie). */
export function nearestFragment(fragments: readonly Range[], atMs: number): number {
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  fragments.forEach((part, index) => {
    const distance = atMs < part.s ? part.s - atMs : atMs > part.e ? atMs - part.e : 0;
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

/**
 * Moves the start ("s", to the start of the word nearest to `atMs`) or the end ("e", to the end of the word) of the fragment nearest to
 * `atMs`. Refuses a fragment shorter than `MIN_FRAGMENT_MS` after the move and one that would run into another fragment of the same short.
 */
export function moveEdge(fragments: readonly Range[], words: readonly TranscriptWord[], edge: "s" | "e", atMs: number): EdgeMove {
  if (words.length === 0 || fragments.length === 0) return { ok: false, reason: "no_words" };
  const index = nearestFragment(fragments, atMs);
  const part = fragments[index] as Range;
  const snapped = snapToWord([...words], atMs, edge === "s" ? "start" : "end");
  const next: Range = edge === "s" ? { s: snapped, e: part.e } : { s: part.s, e: snapped };
  if (next.e - next.s < MIN_FRAGMENT_MS) return { ok: false, reason: edge === "s" ? "start_late" : "end_early" };
  if (fragments.some((other, i) => i !== index && Math.min(other.e, next.e) > Math.max(other.s, next.s))) return { ok: false, reason: "overlap" };
  const changed = next.s !== part.s || next.e !== part.e;
  return { ok: true, fragments: fragments.map((item, i) => (i === index ? next : { s: item.s, e: item.e })), index, changed };
}

/** A saved short with its fragments replaced (its id stays: the renders and the exports refer to it). */
export function withFragments(clip: ClipProject, fragments: readonly Range[]): ClipProject {
  const first = fragments[0] as Range;
  const s = Math.min(...fragments.map((part) => part.s));
  const e = Math.max(...fragments.map((part) => part.e));
  const rest = without(clip, "segments");
  return fragments.length > 1 ? { ...rest, s, e, segments: fragments.map((part) => ({ s: part.s, e: part.e })) } : { ...rest, s: first.s, e: first.e };
}

// ---- what the preview is asked to draw ---------------------------------------------------------------------------------------

/** The effects the preview draws for a saved short: what the stored choices say (`effectsOfShort`), as the preview's own type. */
export function previewEffectsOf(clip: ClipProject, endLine: string, several: boolean): PreviewEffects {
  const effects = effectsOfShort(clip, endLine);
  return {
    transitions: several ? effects.transitions : "cut",
    pushIn: effects.pushIn,
    progressBar: effects.progressBar,
    endCard: effects.endCard,
    hookMs: effects.hookMs,
    captionPosition: (clip.style?.captionPosition ?? null) as CaptionPosition | null,
    accent: effects.accent,
  };
}

/** The request for the preview column of a saved short: its excerpts, the words, the hook, the caption preset and the effects. An audio-only short has no picture to draw on. */
export function requestOfSaved(clip: ClipProject, segments: Range[], words: TranscriptWord[], transcriptDone: boolean, endLine: string, hookOverride?: string): ClipRequest {
  const key = `${clip.id}|${segments.map((part) => `${part.s}-${part.e}`).join(",")}`;
  const video = isVideoShort(clip);
  if (!video) return { key, segments, words, hook: null, captionStyle: null, effects: NO_PREVIEW_EFFECTS };
  const effects = previewEffectsOf(clip, endLine, segments.length > 1);
  const hookOn = styleOf(clip).hookCard;
  const text = hookOverride === undefined ? hookTextOf(clip) : cleanHookText(hookOverride);
  const caption = captionStyleOf(clip, transcriptDone);
  return { key, segments, words, hook: hookOn && text !== "" ? text : null, captionStyle: caption === "off" ? null : caption, effects };
}

/** The request for the preview column of a proposal: its excerpts with the proposal's opening line as the hook and the default captions. */
export function requestOfProposal(id: string, segments: Range[], words: TranscriptWord[], hook: string, transcriptDone: boolean, captions: string): ClipRequest {
  const key = `${id}|${segments.map((part) => `${part.s}-${part.e}`).join(",")}`;
  return { key, segments, words, hook: hook.trim() === "" ? null : hook.trim(), captionStyle: transcriptDone ? captions : null, effects: NO_PREVIEW_EFFECTS };
}

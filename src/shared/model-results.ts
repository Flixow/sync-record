// What the language model answered on a priced click, kept with the project (`model-results.json`), and what the page needs to show it
// again: when it was made, whether the episode changed since, and what of it still fits. Shared by the server and the page. Pure.
//
// Four places can ask the model (chapter titles, the title and description draft, headline ideas for a thumbnail frame, the scene
// plan). Each keeps its last successful answer. Nothing but a successful answer to a click writes it, nothing but the person's own
// "throw it away" removes it; a failed request, a reload, a read, a switch to the rules and back leave it as it is.

import type { Chapter } from "./chapters.js";
import type { SceneOverride } from "./scenes.js";
import { refreshChapterBlock, type ChapterBlockResult, type PublishDraft } from "./publish.js";
import type { Lang } from "./lexicon.js";
import type { ModelOffer } from "./shorts-proposals.js";

export const MODEL_PLACES = ["chapters", "draft", "hooks", "scenes"] as const;
export type ModelPlace = (typeof MODEL_PLACES)[number];

/** Which result of a place is shown: the language model's kept answer, or what the built-in rules make. */
export type ResultUse = "model" | "rules";

/** At most this many frames keep their headline ideas; the one asked for longest ago goes first. Each answer is three short lines, so this is about 2 KB. */
export const HOOKS_KEPT_MAX = 12;

/** What a kept answer was made from; the same two facts the shorts proposals are keyed on. */
export interface ResultKey {
  /** Hash of the transcript file's bytes. */
  transcript: string;
  /** Revision of the episode edit (`edl.json`). */
  edlRev: number;
}

export interface Kept<T> {
  createdAtMs: number;
  key: ResultKey;
  use: ResultUse;
  value: T;
}

export interface KeptDraft {
  draft: PublishDraft;
  /** The chapter list the draft was written with: start times and titles, one line each. */
  chapters: string[];
}

export interface KeptHooks {
  atMs: number;
  hooks: string[];
  /** Hash of the words spoken around the frame when the ideas were asked for. */
  basis: string;
}

export interface KeptScenes {
  segments: number;
  /** The stretches the model was shown, `[s, e]` each. */
  ranges: [number, number][];
  overrides: SceneOverride[];
  highlights: { s: number; e: number; reason: string }[];
  cuts: { s: number; e: number; reason: string }[];
}

export interface ModelResultsFile {
  schemaVersion: 1;
  chapters: Kept<Chapter[]> | null;
  draft: Kept<KeptDraft> | null;
  /** By the frame's time in ms, as text. */
  hooks: Record<string, Kept<KeptHooks>>;
  scenes: Kept<KeptScenes> | null;
}

export const emptyResults = (): ModelResultsFile => ({ schemaVersion: 1, chapters: null, draft: null, hooks: {}, scenes: null });

/** What the episode did to a kept answer since it was made. Every count is over the kept answer's own items. */
export interface Staleness {
  /** The episode edit changed after the answer was made. */
  edited: boolean;
  /** The transcript was written again after the answer was made: the words may differ. */
  transcriptChanged: boolean;
  /** Items in the kept answer (chapters, stretches), 1 for a draft or the ideas of a frame. */
  total: number;
  /** Items that still match the episode as it is now. */
  fits: number;
  /** Items of the episode now that the kept answer has nothing for (new chapters, new stretches). */
  added: number;
  /** What the answer was written from differs now: the chapter list of a draft, the words around a frame. */
  basisChanged: boolean;
}

export interface KeptInfo {
  createdAtMs: number;
  use: ResultUse;
  staleness: Staleness;
  /** The draft only: what became of the chapter block of the description against the cut as it is now (see `keptDraftBlock`). */
  chapterBlock?: Pick<ChapterBlockResult, "status" | "reason">;
}

/** What the page needs of one place: the estimate of the next click (with what it would replace), and the kept answer. */
export interface ModelPlaceView {
  offer: ModelOffer;
  kept: KeptInfo | null;
}

/** True when anything of the episode differs from what the answer was made from. */
export const isStale = (s: Staleness): boolean => s.edited || s.transcriptChanged || s.basisChanged || s.fits < s.total || s.added > 0;

export const sameResultKey = (a: ResultKey, b: ResultKey): boolean => a.transcript === b.transcript && a.edlRev === b.edlRev;

export function stalenessOf(made: ResultKey, now: ResultKey, counts: { total: number; fits: number; added?: number; basisChanged?: boolean }): Staleness {
  return { edited: made.edlRev !== now.edlRev, transcriptChanged: made.transcript !== now.transcript, total: counts.total, fits: counts.fits, added: counts.added ?? 0, basisChanged: counts.basisChanged ?? false };
}

/** The chapters a kept draft was written with, from its `chapterLines`; null when a line is not one. */
export function parseChapterLines(lines: string[]): Chapter[] | null {
  const chapters: Chapter[] = [];
  for (const line of lines) {
    const match = /^(\d+) ([\s\S]*)$/u.exec(line);
    if (match === null) return null;
    chapters.push({ startMs: Number(match[1]), title: match[2] ?? "" });
  }
  return chapters;
}

/**
 * The chapter block of a kept draft's description for the chapters in effect now. Computed whenever the draft is read; the file keeps what the
 * model wrote. Blocked (`changed`) when the chapter list the draft was written with cannot be read back.
 */
export function keptDraftBlock(kept: KeptDraft, now: Chapter[], language: Lang): ChapterBlockResult {
  const written = parseChapterLines(kept.chapters);
  if (written === null) return { status: "blocked", reason: "changed", description: kept.draft.description };
  return refreshChapterBlock(kept.draft.description, written, now, language);
}

/** One line per chapter, as the draft prompt lists them: what a draft was written with. */
export const chapterLines = (chapters: Chapter[]): string[] => chapters.map((chapter) => `${chapter.startMs} ${chapter.title}`);

/**
 * The chapters of the episode as it is now, with the model's titles where a kept chapter starts at the same time. Chapters whose
 * times moved or vanished lose their model title (the rules' title stands in); the list stays one YouTube accepts.
 */
export function applyKeptTitles(current: Chapter[], kept: Chapter[]): { chapters: Chapter[]; fits: number; added: number } {
  const byStart = new Map(kept.map((chapter) => [chapter.startMs, chapter.title]));
  let fits = 0;
  const chapters = current.map((chapter) => {
    const title = byStart.get(chapter.startMs);
    if (title === undefined) return chapter;
    fits++;
    return { ...chapter, title };
  });
  return { chapters, fits, added: current.length - fits };
}

/** Stretches of the kept answer that are still stretches of the episode (same start and end), and how many stretches the episode has that it did not see. */
export function matchRanges(now: readonly [number, number][], kept: readonly [number, number][]): { fits: number; added: number } {
  const current = new Set(now.map(([s, e]) => `${s}-${e}`));
  const fits = kept.filter(([s, e]) => current.has(`${s}-${e}`)).length;
  const seen = new Set(kept.map(([s, e]) => `${s}-${e}`));
  return { fits, added: now.filter(([s, e]) => !seen.has(`${s}-${e}`)).length };
}

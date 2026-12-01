// What each place says about its kept model answer: the estimate of the next click and the staleness of the kept one. Pure reads of
// `model-results.json` and of the episode as it is now; nothing here calls the model or writes a file.

import { applyKeptTitles, chapterLines, keptDraftBlock, matchRanges, stalenessOf, type KeptInfo, type Kept, type ModelPlaceView, type ModelResultsFile, type ResultKey } from "../../shared/model-results.js";
import type { Chapter } from "../../shared/chapters.js";
import type { DraftInput } from "../../shared/publish.js";
import type { PlanSegment } from "../../shared/scene-plan.js";
import type { TranscriptWord } from "../../shared/transcript.js";
import type { LlmSettings } from "./llm.js";
import { chapterTitlesPrompt, draftPrompt, hooksPrompt, scenePlanPrompt, type HookPrompt } from "./llm.js";
import { promptOffer } from "./model-offer.js";

const replacesOf = (kept: Kept<unknown> | null, count: number): { createdAtMs: number; count: number } | null => (kept === null ? null : { createdAtMs: kept.createdAtMs, count });

const infoOf = (kept: Kept<unknown>, staleness: KeptInfo["staleness"]): KeptInfo => ({ createdAtMs: kept.createdAtMs, use: kept.use, staleness });

/**
 * The chapters as the page shows them: the rules' chapters of the episode as it is now, with the model's titles on the chapters that start
 * where a kept one did (when the person has the model's result selected). The estimate is for titling the rules' chapters now.
 */
export function chaptersPlace(llm: LlmSettings | null, results: ModelResultsFile, key: ResultKey, base: Chapter[], words: TranscriptWord[], language: "en" | "pl"): { chapters: Chapter[]; model: ModelPlaceView } {
  const kept = results.chapters;
  const applied = kept === null ? null : applyKeptTitles(base, kept.value);
  const chapters = kept !== null && kept.use === "model" && applied !== null ? applied.chapters : base;
  return {
    chapters,
    model: {
      offer: promptOffer(llm, chapterTitlesPrompt(base, words, language), replacesOf(kept, kept?.value.length ?? 0)),
      kept: kept === null || applied === null ? null : infoOf(kept, stalenessOf(kept.key, key, { total: kept.value.length, fits: applied.fits, added: applied.added })),
    },
  };
}

/** The draft place: the kept draft says what chapter list it was written with and what became of the chapter block of its description; the estimate is for the draft as it would be asked for now. */
export function draftPlace(llm: LlmSettings | null, results: ModelResultsFile, key: ResultKey, input: DraftInput): ModelPlaceView {
  const kept = results.draft;
  const basisChanged = kept !== null && JSON.stringify(kept.value.chapters) !== JSON.stringify(chapterLines(input.chapters));
  const stale = kept === null ? null : stalenessOf(kept.key, key, { total: 1, fits: basisChanged || kept.key.transcript !== key.transcript ? 0 : 1, basisChanged });
  const block = kept === null ? null : keptDraftBlock(kept.value, input.chapters, input.language);
  return { offer: promptOffer(llm, draftPrompt(input), replacesOf(kept, 1)), kept: kept === null || stale === null || block === null ? null : { ...infoOf(kept, stale), chapterBlock: { status: block.status, reason: block.reason } } };
}

/** The headline ideas of one frame: kept for that frame only; "basis" is the words spoken around it. */
export function hooksPlace(llm: LlmSettings | null, results: ModelResultsFile, key: ResultKey, atMs: number, input: HookPrompt, basis: string): { kept: Kept<ModelResultsFile["hooks"][string]["value"]> | null; model: ModelPlaceView } {
  const kept = results.hooks[String(atMs)] ?? null;
  const basisChanged = kept !== null && kept.value.basis !== basis;
  return {
    kept,
    model: {
      offer: promptOffer(llm, hooksPrompt(input), replacesOf(kept, kept?.value.hooks.length ?? 0)),
      kept: kept === null ? null : infoOf(kept, stalenessOf(kept.key, key, { total: 1, fits: basisChanged ? 0 : 1, basisChanged })),
    },
  };
}

/** The scene plan: the kept stretches against the stretches the episode has now. */
export function scenesPlace(llm: LlmSettings | null, results: ModelResultsFile, key: ResultKey, segments: PlanSegment[]): ModelPlaceView {
  const kept = results.scenes;
  const { fits, added } = kept === null ? { fits: 0, added: 0 } : matchRanges(segments.map((segment): [number, number] => [segment.s, segment.e]), kept.value.ranges);
  return { offer: promptOffer(llm, scenePlanPrompt(segments), replacesOf(kept, kept?.value.segments ?? 0)), kept: kept === null ? null : infoOf(kept, stalenessOf(kept.key, key, { total: kept.value.ranges.length, fits, added })) };
}

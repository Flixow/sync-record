// The proposals the server keeps for a project (`shorts-proposals.json`): what the rules (or, on a priced click, the model) found,
// which of them the host discarded, and what the data was when they were made. Shared by the server and the page.

import type { ClipSuggestion } from "./clips.js";

/** The rules show at most this many shorts without a click. */
export const AUTO_PROPOSALS_MAX = 3;
/** The third proposal is dropped when it scores below this share of the first: two good shorts beat three with a weak one. */
export const AUTO_WEAK_RATIO = 0.6;

/** What a proposal list was made from; a rule list whose key differs from the current one is recomputed, a model list is kept and marked. */
export interface ProposalsKey {
  /** Hash of the transcript file's bytes. */
  transcript: string;
  /** Revision of the episode edit (`edl.json`): its cuts change which words the shorts may use. */
  edlRev: number;
}

/** One list of proposals with the data it was made from and the proposals the host discarded from it. */
export interface StoredList {
  key: ProposalsKey;
  createdAtMs: number;
  /** The run (shorts-suggest.json) that made this list; null for the one the transcript job made. */
  runId: string | null;
  proposals: ClipSuggestion[];
  /** Ids of proposals the host discarded from this list; they stay off it across reloads. The rules' list keeps them across "propose again" and an edit, the model's list has its own. */
  discarded: string[];
}

/**
 * `shorts-proposals.json`: the two lists side by side. `rules` is the built-in rules' (recomputed when the transcript or the edit
 * changes, and by "propose again"); `model` is the list a priced run made, kept until the next priced run replaces it. Nothing but
 * a priced click writes `model` and nothing deletes it.
 */
export interface ShortsProposalsFile {
  schemaVersion: 2;
  rules: StoredList | null;
  model: StoredList | null;
}

export type ProposalList = "rule" | "model";
export const sameKey = (a: ProposalsKey, b: ProposalsKey): boolean => a.transcript === b.transcript && a.edlRev === b.edlRev;

/**
 * The shorts the rules show without a click: the best two or three of the candidates that were not discarded. Candidates come
 * best first (`suggestClips`), already at most 20 % overlapping each other.
 */
export function pickAutomatic(candidates: ClipSuggestion[], discarded: readonly string[] = []): ClipSuggestion[] {
  const open = candidates.filter((clip) => !discarded.includes(clip.id)).sort((a, b) => b.score - a.score);
  const picked = open.slice(0, AUTO_PROPOSALS_MAX);
  const first = picked[0];
  const last = picked[AUTO_PROPOSALS_MAX - 1];
  if (first && last && picked.length === AUTO_PROPOSALS_MAX && last.score < AUTO_WEAK_RATIO * first.score) picked.pop();
  return picked;
}

// ---- the price of asking the model ---------------------------------------------------------------------------------------

/** Characters per token the estimate assumes (Polish is the pessimistic case; the prompt budget in src/shared/shorts.ts uses the same). */
export const CHARS_PER_TOKEN = 3;
/** What a typical answer of the shorts agent holds: a few shorts with a title, hook and reason each. */
export const TYPICAL_ANSWER_TOKENS = 2500;

export interface ModelPrice {
  /** USD per million input tokens. */
  inUsdPerMTok: number;
  /** USD per million output tokens (thinking counts as output). */
  outUsdPerMTok: number;
}

/** Prices the code knows: not a price list read from the provider, an assumption recorded in docs/shorts.md; `LLM_PRICE_*` overrides it. */
export const KNOWN_PRICES: Readonly<Record<string, ModelPrice>> = { "claude-opus-5-5": { inUsdPerMTok: 5, outUsdPerMTok: 25 } };

export interface RunEstimate {
  inputTokens: number;
  typicalOutputTokens: number;
  maxOutputTokens: number;
  /** Null when no price is known (a model that is not on the table and has no configured price). */
  usdTypical: number | null;
  usdMax: number | null;
}

/** What one model run would cost, from the length of the prompt it sends and the model's price. An estimate: the real count is the provider's. */
export function estimateRun(input: { promptChars: number; maxOutputTokens: number; price: ModelPrice | null }): RunEstimate {
  const inputTokens = Math.ceil(input.promptChars / CHARS_PER_TOKEN);
  const typicalOutputTokens = Math.min(TYPICAL_ANSWER_TOKENS, input.maxOutputTokens);
  const usd = (out: number): number | null => (input.price === null ? null : (inputTokens * input.price.inUsdPerMTok + out * input.price.outUsdPerMTok) / 1_000_000);
  return { inputTokens, typicalOutputTokens, maxOutputTokens: input.maxOutputTokens, usdTypical: usd(typicalOutputTokens), usdMax: usd(input.maxOutputTokens) };
}

/** What the page needs to offer (or withhold) the priced model control. */
export interface ModelOffer {
  /** A model is configured on the server. */
  available: boolean;
  /** The model runs on this machine: the transcript does not leave it, and there is no per-call price. */
  local: boolean;
  model: string | null;
  /** Null when no model is available or the project has no transcript. */
  estimate: RunEstimate | null;
  /** The list a click would replace (made at `createdAtMs`, with this many proposals left after discards); null when there is none. */
  replaces: { createdAtMs: number; count: number } | null;
}

/** Why a model proposal may no longer fit the episode, as the page says it. */
export type OutdatedReason = "cut" | "transcript";

/** What the page needs to say about a model list that was made before the episode or its transcript changed. */
export interface ModelStaleness {
  /** The episode was edited after the list was made. */
  edited: boolean;
  /** The transcript was written again after the list was made: the words may differ, so nothing can be checked. */
  transcriptChanged: boolean;
  /** Proposals (ids) an excerpt of which now crosses a removed range; with a changed transcript, every proposal. */
  outdated: { id: string; reason: OutdatedReason }[];
}

export interface RuleListView {
  /** What is shown: the stored list without the discarded ones. */
  proposals: ClipSuggestion[];
  runId: string | null;
  createdAtMs: number;
}

export interface ModelListView {
  proposals: ClipSuggestion[];
  runId: string | null;
  createdAtMs: number;
  staleness: ModelStaleness;
}

export interface ProposalsView {
  /** "no_transcript": nothing to propose from yet. */
  status: "ready" | "no_transcript";
  /** The rules' list: always current (recomputed first when stale). */
  rules: RuleListView;
  /** The list the model made on a priced click, as it was made; null: none was made. */
  modelList: ModelListView | null;
  model: ModelOffer;
}

/** Which of a model list's proposals no longer fit: an excerpt that crosses a range the episode edit removed since. */
export function outdatedProposals(list: Pick<StoredList, "proposals">, removed: readonly { s: number; e: number }[], transcriptChanged: boolean): ModelStaleness["outdated"] {
  if (transcriptChanged) return list.proposals.map((clip) => ({ id: clip.id, reason: "transcript" as const }));
  return list.proposals.flatMap((clip) => {
    const parts = clip.segments ?? [{ s: clip.s, e: clip.e }];
    return parts.some((part) => removed.some((range) => range.s < part.e && range.e > part.s)) ? [{ id: clip.id, reason: "cut" as const }] : [];
  });
}

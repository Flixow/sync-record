// The rule signals of the clip scorer that need more than one window's numbers: the hook of a window's first sentence, how central
// its words are to the episode, whether it sits in the intro or outro, whether it is greeting talk or opens on a vague reference,
// reaction peaks on the other speakers' tracks, and the topic of a window for the diversity pass. Pure and deterministic.
// `suggestClips` (src/shared/clips.ts) turns these 0..1 measures into score with the weights below.

import { segmentTopics, topKeywords } from "./chapters.js";
import type { Sentence } from "./clips.js";
import { hookKinds, isHousekeeping, opensVague, stem, termsOf, tokenize, type Lang } from "./lexicon.js";
import { LEVEL_FLOOR_DB, LEVEL_FRAME_MS } from "./project.js";
import { meanLevelDb, type TranscriptWord } from "./transcript.js";

// ---- weights --------------------------------------------------------------------------------------------------------------
// Reasoned defaults on the scale of the base score (0..1 before a marker). A bonus is added, a penalty subtracted. None is a gate.

/** Bonus at two or more hook kinds in the first sentence (one kind earns half). */
export const HOOK_WEIGHT = 0.12;
/** Bonus at the densest window: its words are the episode's top keywords at CENTRALITY_FULL_RATIO times the episode average. */
export const CENTRALITY_WEIGHT = 0.1;
/** Bonus at two or more reaction peaks of another speaker inside the window (one earns half). */
export const REACTION_WEIGHT = 0.05;
/** Penalty for a window that lies wholly inside the first or last EDGE_MS of the episode (a partial overlap pays its share). */
export const EDGE_WEIGHT = 0.15;
/** Penalty at two or more greeting, sign-off or sponsor sentences in the window (one costs half). */
export const HOUSEKEEPING_WEIGHT = 0.12;
/** Small penalty for a first sentence that opens with an unresolved pronoun or demonstrative. */
export const VAGUE_WEIGHT = 0.06;

export interface SignalWeights {
  hook: number;
  centrality: number;
  reaction: number;
  edge: number;
  housekeeping: number;
  vague: number;
}

export const DEFAULT_SIGNAL_WEIGHTS: Readonly<SignalWeights> = { hook: HOOK_WEIGHT, centrality: CENTRALITY_WEIGHT, reaction: REACTION_WEIGHT, edge: EDGE_WEIGHT, housekeeping: HOUSEKEEPING_WEIGHT, vague: VAGUE_WEIGHT };

/** The intro and outro zones: the first and the last 3 minutes. */
export const EDGE_MS = 180_000;
/** An episode shorter than this has no intro or outro zone: the zones would cover most of it, and there is no middle to prefer. */
export const EDGE_MIN_EPISODE_MS = 600_000;
/** The keywords that define the episode's centre. */
export const CENTRAL_KEYWORDS = 12;
/** A window whose share of top-keyword terms is this multiple of the episode's average scores the full centrality bonus. */
export const CENTRALITY_FULL_RATIO = 2.5;
/** A reaction peak lasts at least this long and at most the other bound, in ms. */
const PEAK_MIN_MS = 200;
const PEAK_MAX_MS = 3000;
/** A track counts as loud for a peak at this many dB below the median level of its own sentences. */
const PEAK_BELOW_SPEECH_DB = 6;
/** Words of a track are padded by this much before a frame counts as "not speaking". */
const PEAK_WORD_PAD_MS = 100;
/** Peaks needed for the full reaction bonus; hook kinds likewise. */
const FULL_PEAKS = 2;
const FULL_HOOK_KINDS = 2;
const FULL_HOUSEKEEPING = 2;
/** A candidate of a fresh topic within this share of the best score is taken before a second one of a topic already picked. */
export { AUTO_WEAK_RATIO as DIVERSITY_RATIO } from "./shorts-proposals.js";

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

// ---- the per-episode context ------------------------------------------------------------------------------------------------

export interface SignalContext {
  /** 0..1: how strong a hook the first sentence of the window starting at sentence `i` has. */
  hook(i: number): number;
  /** 0..1: how dense sentences i..j are in the episode's top keywords, against the episode average. */
  centrality(i: number, j: number): number;
  /** 0..1: the share of the window that lies in the intro or outro zone. */
  edge(s: number, e: number): number;
  /** 0..1: greeting and sponsor sentences among i..j. */
  housekeeping(i: number, j: number): number;
  /** Whether the window opens on a vague reference (never for a question). */
  vague(i: number): boolean;
  /** 0..1: reaction peaks of speakers other than the window's own inside [s, e]. */
  reaction(s: number, e: number): number;
  /** Index of the topic (segmentTopics) that the moment `ms` belongs to. */
  topicOf(ms: number): number;
}

export interface SignalInput {
  sentences: Sentence[];
  words: TranscriptWord[];
  durationMs: number;
  lang: Lang;
  /** The level track of each speaker, by participant id. */
  trackOf: Map<string, Int8Array>;
}

/** Start times of reaction peaks: a stretch of 0.2-3 s in which one track is the loudest, as loud as that speaker's own speech, and has no word. */
function reactionPeaks(sentences: Sentence[], trackOf: Map<string, Int8Array>): number[] {
  if (trackOf.size < 2) return [];
  const tracks = [...trackOf].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const frames = Math.max(...tracks.map(([, levels]) => levels.length));
  const threshold = new Map<string, number>();
  const speaking = new Map<string, Uint8Array>();
  for (const [pid, levels] of tracks) {
    const own = sentences.filter((sentence) => sentence.pid === pid);
    const dbs = own.map((sentence) => meanLevelDb(levels, sentence.s, sentence.e)).filter((db) => db > -90).sort((a, b) => a - b);
    if (dbs.length === 0) continue;
    threshold.set(pid, (dbs[dbs.length >> 1] as number) - PEAK_BELOW_SPEECH_DB);
    const mask = new Uint8Array(frames);
    for (const sentence of own) {
      for (const word of sentence.words) {
        const from = Math.max(0, Math.floor((word.s - PEAK_WORD_PAD_MS) / LEVEL_FRAME_MS));
        const to = Math.min(frames, Math.ceil((word.e + PEAK_WORD_PAD_MS) / LEVEL_FRAME_MS));
        mask.fill(1, from, Math.max(from, to));
      }
    }
    speaking.set(pid, mask);
  }
  const minFrames = Math.ceil(PEAK_MIN_MS / LEVEL_FRAME_MS);
  const maxFrames = Math.floor(PEAK_MAX_MS / LEVEL_FRAME_MS);
  const peaks: number[] = [];
  for (const [pid, levels] of tracks) {
    const limit = threshold.get(pid);
    const mask = speaking.get(pid);
    if (limit === undefined || mask === undefined) continue;
    let runStart = -1;
    const close = (end: number): void => {
      if (runStart >= 0 && end - runStart >= minFrames && end - runStart <= maxFrames) peaks.push(runStart * LEVEL_FRAME_MS);
      runStart = -1;
    };
    for (let f = 0; f < frames; f++) {
      const level = levels[f] ?? LEVEL_FLOOR_DB;
      let loudest = level >= limit && mask[f] === 0;
      if (loudest) for (const [other, otherLevels] of tracks) if (other !== pid && (otherLevels[f] ?? LEVEL_FLOOR_DB) >= level) loudest = false;
      if (loudest) {
        if (runStart < 0) runStart = f;
      } else close(f);
    }
    close(frames);
  }
  return peaks.sort((a, b) => a - b);
}

/** Builds the measures once per episode; every window then costs a few array reads. */
export function buildSignalContext(input: SignalInput): SignalContext {
  const { sentences, durationMs, lang } = input;
  const n = sentences.length;

  const hooks = sentences.map((sentence) => clamp01(hookKinds(sentence.text, lang).length / FULL_HOOK_KINDS));
  const vagueOpen = sentences.map((sentence) => !sentence.question && opensVague(sentence.text, lang));
  const housekeepingPrefix = [0];
  for (const sentence of sentences) housekeepingPrefix.push((housekeepingPrefix[housekeepingPrefix.length - 1] as number) + (isHousekeeping(sentence.text) ? 1 : 0));

  const keywords = new Set(topKeywords(input.words, CENTRAL_KEYWORDS, lang).map((keyword) => stem(tokenize(keyword.text)[0] ?? "", lang)));
  const hitPrefix = [0];
  const termPrefix = [0];
  for (const sentence of sentences) {
    const terms = termsOf(sentence.text, lang);
    hitPrefix.push((hitPrefix[hitPrefix.length - 1] as number) + terms.filter((term) => keywords.has(term)).length);
    termPrefix.push((termPrefix[termPrefix.length - 1] as number) + terms.length);
  }
  const average = (termPrefix[n] as number) > 0 ? (hitPrefix[n] as number) / (termPrefix[n] as number) : 0;

  const topics = segmentTopics(input.words, durationMs, { lang });
  const zone = durationMs >= EDGE_MIN_EPISODE_MS ? EDGE_MS : 0;
  const peaks = reactionPeaks(sentences, input.trackOf);

  const lowerBound = (values: number[], x: number): number => {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((values[mid] as number) < x) low = mid + 1;
      else high = mid;
    }
    return low;
  };

  return {
    hook: (i) => hooks[i] as number,
    centrality: (i, j) => {
      const terms = (termPrefix[j + 1] as number) - (termPrefix[i] as number);
      if (terms === 0 || average === 0) return 0;
      const ratio = ((hitPrefix[j + 1] as number) - (hitPrefix[i] as number)) / terms / average;
      return clamp01((ratio - 1) / (CENTRALITY_FULL_RATIO - 1));
    },
    edge: (s, e) => {
      if (e <= s || zone <= 0) return 0;
      const inIntro = Math.max(0, Math.min(e, zone) - Math.max(s, 0));
      const inOutro = Math.max(0, Math.min(e, durationMs) - Math.max(s, durationMs - zone));
      return clamp01((inIntro + inOutro) / (e - s));
    },
    housekeeping: (i, j) => clamp01(((housekeepingPrefix[j + 1] as number) - (housekeepingPrefix[i] as number)) / FULL_HOUSEKEEPING),
    vague: (i) => vagueOpen[i] as boolean,
    reaction: (s, e) => clamp01((lowerBound(peaks, e) - lowerBound(peaks, s)) / FULL_PEAKS),
    topicOf: (ms) => {
      const found = topics.findIndex((topic) => ms >= topic.s && ms < topic.e);
      return found < 0 ? topics.length - 1 : found;
    },
  };
}

// ---- diversity ---------------------------------------------------------------------------------------------------------------

export interface Pickable {
  s: number;
  e: number;
  score: number;
  topic: number;
}

/**
 * The greedy pick with a diversity pass. Candidates come best first. At every step the best candidate that does not clash (overlap above
 * `maxOverlap` of the shorter one) with a pick is taken, except that when a candidate of a topic nobody was picked from yet scores within
 * `ratio` of the best, that one is taken instead: a second proposal about the same topic is returned only when no other topic has a candidate
 * that close. The returned scores never rise along the pick order (a later pick is clamped to the one before it), so a caller that sorts by
 * score, as `pickAutomatic` does, keeps the order of the picks; `demoted` marks a pick whose score was lowered that way. Deterministic:
 * ties go to the earlier candidate in the input order.
 */
export function pickDiverse<T extends Pickable>(candidates: T[], limit: number, maxOverlap: number, ratio: number): { pick: T; score: number; demoted: boolean }[] {
  const blocked = new Uint8Array(candidates.length);
  const used = new Set<number>();
  const picks: { pick: T; score: number; demoted: boolean }[] = [];
  let best: number | null = null;
  while (picks.length < limit) {
    let firstOpen = -1;
    let fresh = -1;
    for (let k = 0; k < candidates.length; k++) {
      if (blocked[k] === 1) continue;
      if (firstOpen < 0) firstOpen = k;
      if (!used.has((candidates[k] as T).topic)) {
        fresh = k;
        break;
      }
    }
    if (firstOpen < 0) break;
    best ??= (candidates[firstOpen] as T).score;
    const close = fresh >= 0 && (candidates[fresh] as T).score >= best - (1 - ratio) * Math.abs(best);
    const chosen = close ? fresh : firstOpen;
    const pick = candidates[chosen] as T;
    const before = picks[picks.length - 1]?.score ?? Infinity;
    picks.push({ pick, score: Math.min(pick.score, before), demoted: pick.score > before });
    used.add(pick.topic);
    for (let k = 0; k < candidates.length; k++) {
      if (blocked[k] === 1) continue;
      const other = candidates[k] as T;
      const overlap = Math.min(pick.e, other.e) - Math.max(pick.s, other.s);
      if (k === chosen || (overlap > 0 && overlap > maxOverlap * Math.min(pick.e - pick.s, other.e - other.s))) blocked[k] = 1;
    }
  }
  return picks;
}

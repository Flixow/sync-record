import type { Range } from "../../shared/edl.js";

/** The word starts inside a fragment (the fragment's own start counts a hair early, as the board draws it). */
export const WORD_IN = 1;
/** The first word of a fragment. */
export const WORD_EDGE_START = 2;
/** The last word of a fragment. */
export const WORD_EDGE_END = 4;

/** A word that starts this close before a fragment's start still belongs to it (ms). */
const START_SLACK_MS = 10;

/** Index of the first value in `values` (ascending) that is at or after `ms`; `values.length` when none is. */
function firstAtOrAfter(values: readonly number[], ms: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((values[mid] as number) < ms) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Which words of the transcript lie inside the excerpts of the open short: one flag set per word (`WORD_IN`, plus `WORD_EDGE_START` /
 * `WORD_EDGE_END` on the first and last word of each excerpt). A word belongs to an excerpt when it starts inside it. `starts` is
 * the start of every word on the project timeline (ms, ascending).
 */
export function rangeWordFlags(starts: readonly number[], fragments: readonly Range[]): number[] {
  const flags = new Array<number>(starts.length).fill(0);
  for (const fragment of fragments) {
    const first = firstAtOrAfter(starts, fragment.s - START_SLACK_MS);
    const end = firstAtOrAfter(starts, fragment.e);
    if (end <= first) continue;
    for (let i = first; i < end; i++) flags[i] = (flags[i] as number) | WORD_IN;
    flags[first] = (flags[first] as number) | WORD_EDGE_START;
    flags[end - 1] = (flags[end - 1] as number) | WORD_EDGE_END;
  }
  return flags;
}

/** Index of the first word that starts at or after the start of the first excerpt (the one the transcript scrolls to); -1 when there is none. */
export function firstRangeWord(starts: readonly number[], fragments: readonly Range[]): number {
  const first = fragments[0];
  if (!first) return -1;
  const index = firstAtOrAfter(starts, first.s - START_SLACK_MS);
  return index < starts.length ? index : -1;
}

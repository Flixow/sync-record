import { describe, expect, it } from "vitest";
import { WORD_EDGE_END, WORD_EDGE_START, WORD_IN, firstRangeWord, rangeWordFlags } from "../../src/web/lib/range-words.js";

const starts = [0, 500, 1000, 1500, 2000, 2500, 3000, 3500];

describe("rangeWordFlags", () => {
  it("marks the words that start inside a fragment, with the edges on the first and the last", () => {
    const flags = rangeWordFlags(starts, [{ s: 1000, e: 2500 }]);
    expect(flags).toEqual([0, 0, WORD_IN | WORD_EDGE_START, WORD_IN, WORD_IN | WORD_EDGE_END, 0, 0, 0]);
  });
  it("takes a word that starts a hair before the fragment, and not one that starts at its end", () => {
    const flags = rangeWordFlags([995, 1500, 2000], [{ s: 1000, e: 2000 }]);
    expect(flags).toEqual([WORD_IN | WORD_EDGE_START, WORD_IN | WORD_EDGE_END, 0]);
  });
  it("gives one word both edges and handles several fragments", () => {
    const flags = rangeWordFlags(starts, [{ s: 500, e: 900 }, { s: 3000, e: 4000 }]);
    expect(flags[1]).toBe(WORD_IN | WORD_EDGE_START | WORD_EDGE_END);
    expect(flags[6]).toBe(WORD_IN | WORD_EDGE_START);
    expect(flags[7]).toBe(WORD_IN | WORD_EDGE_END);
    expect(flags[2]).toBe(0);
  });
  it("marks nothing for no fragments or a fragment with no word", () => {
    expect(rangeWordFlags(starts, [])).toEqual(new Array(8).fill(0));
    expect(rangeWordFlags(starts, [{ s: 1100, e: 1400 }])).toEqual(new Array(8).fill(0));
  });
});

describe("firstRangeWord", () => {
  it("finds the first word of the first fragment", () => {
    expect(firstRangeWord(starts, [{ s: 1200, e: 2000 }])).toBe(3);
    expect(firstRangeWord(starts, [])).toBe(-1);
    expect(firstRangeWord(starts, [{ s: 9000, e: 9500 }])).toBe(-1);
  });
});

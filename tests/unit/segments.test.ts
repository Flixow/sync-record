import { describe, expect, it } from "vitest";
import { adjustClip, clipLengthMs, clipSegments, clipText, splitSentences, type ClipSuggestion } from "../../src/shared/clips.js";
import { excerptPieces, MAX_SEGMENTS, parseSegments, scenesOnSegments, segmentsAfterEdl, segmentsBounds, segmentsId, segmentsLengthMs, snapSegments, wordsOnSegments } from "../../src/shared/segments.js";
import type { Scene } from "../../src/shared/scenes.js";
import { script, SPEAKERS, type Line } from "../support/talk.js";

const word = (t: string, s: number, e: number) => ({ t, s, e, src: "a", pid: SPEAKERS.A });

describe("segment arithmetic", () => {
  it("adds the lengths and finds the bounds whatever the order", () => {
    const parts = [{ s: 50_000, e: 60_000 }, { s: 5000, e: 9000 }];
    expect(segmentsLengthMs(parts)).toBe(14_000);
    expect(segmentsBounds(parts)).toEqual({ s: 5000, e: 60_000 });
  });

  it("keeps the old id of a single moment and gives a compilation an id that depends on the excerpts and their order", () => {
    expect(segmentsId([{ s: 1000, e: 31_000 }])).toBe("clip-1000-31000");
    const a = segmentsId([{ s: 1000, e: 9000 }, { s: 20_000, e: 29_000 }]);
    expect(a).toMatch(/^clip-c2-[a-z0-9]+$/u);
    expect(a).toBe(segmentsId([{ s: 1000, e: 9000 }, { s: 20_000, e: 29_000 }]));
    expect(a).not.toBe(segmentsId([{ s: 20_000, e: 29_000 }, { s: 1000, e: 9000 }]));
    // every id fits the pattern the project API accepts for a clip
    expect(a).toMatch(/^[a-z0-9][a-z0-9-]{5,63}$/u);
    expect(segmentsId([{ s: 1000, e: 31_000 }])).toMatch(/^[a-z0-9][a-z0-9-]{5,63}$/u);
  });
});

describe("parseSegments", () => {
  it("accepts one to six ranges, rounds them and keeps their order", () => {
    expect(parseSegments([{ s: 9000.4, e: 12_000.6 }, { s: 100, e: 2000 }], 60_000)).toEqual([{ s: 9000, e: 12_001 }, { s: 100, e: 2000 }]);
    expect(parseSegments(Array.from({ length: MAX_SEGMENTS }, (_, i) => ({ s: i * 1000, e: i * 1000 + 500 })), 60_000)).toHaveLength(MAX_SEGMENTS);
  });

  it("shortens a range that runs past the end, and refuses everything that is not a list of sane ranges", () => {
    expect(parseSegments([{ s: 50_000, e: 70_000 }], 60_000)).toEqual([{ s: 50_000, e: 60_000 }]);
    const bad: unknown[] = [null, "x", {}, [], [null], [{}], [{ s: "1", e: 2 }], [{ s: 5, e: 5 }], [{ s: 9, e: 3 }], [{ s: -1, e: 4 }], [{ s: Number.NaN, e: 4 }], [{ s: 0, e: Infinity }], [{ s: 70_000, e: 80_000 }], Array.from({ length: MAX_SEGMENTS + 1 }, (_, i) => ({ s: i * 1000, e: i * 1000 + 500 }))];
    for (const value of bad) expect(() => parseSegments(value, 60_000), JSON.stringify(value)).toThrow("invalid segments");
  });
});

describe("cutting a short out of the episode edit", () => {
  it("takes the removed ranges out of every segment, keeping the order, and splits a segment that holds a cut", () => {
    const parts = segmentsAfterEdl([{ s: 20_000, e: 30_000 }, { s: 1000, e: 6000 }, { s: 40_000, e: 45_000 }], { removed: [{ s: 24_000, e: 26_000 }, { s: 0, e: 3000 }, { s: 39_000, e: 50_000 }] } as never);
    expect(parts).toEqual([{ s: 20_000, e: 24_000 }, { s: 26_000, e: 30_000 }, { s: 3000, e: 6000 }]);
  });

  it("puts the segments on the frame grid without merging or sorting them", () => {
    const parts = snapSegments([{ s: 20_010, e: 23_005 }, { s: 1000, e: 1010 }, { s: 500, e: 4000 }], 30);
    expect(parts).toHaveLength(2);
    expect((parts[0] as { s: number }).s).toBeCloseTo(20_000, -2);
    expect((parts[1] as { s: number }).s).toBeLessThan((parts[0] as { s: number }).s);
  });
});

describe("what plays when", () => {
  it("lays the words of the excerpts one after another on the short's own timeline", () => {
    const words = [word("late", 50_000, 50_400), word("line", 50_500, 50_900), word("early", 2000, 2400), word("one", 2500, 2900), word("skipped", 20_000, 20_300)];
    const out = wordsOnSegments(words, [{ s: 50_000, e: 51_000 }, { s: 2000, e: 3000 }]);
    expect(out.map((item) => [item.t, item.s, item.e])).toEqual([["late", 0, 400], ["line", 500, 900], ["early", 1000, 1400], ["one", 1500, 1900]]);
  });

  it("lays the scenes of the excerpts on the same timeline and joins neighbours that show the same thing", () => {
    const scenes: Scene[] = [{ s: 0, e: 30_000, sources: ["a"], layout: "single" } as unknown as Scene, { s: 30_000, e: 60_000, sources: ["b"], layout: "single" } as unknown as Scene];
    const out = scenesOnSegments(scenes, [{ s: 40_000, e: 45_000 }, { s: 5000, e: 9000 }, { s: 12_000, e: 14_000 }]);
    expect(out.map((scene) => [scene.s, scene.e, scene.sources[0]])).toEqual([[0, 5000, "b"], [5000, 11_000, "a"]]);
  });
});

describe("adjusting one excerpt of a compilation", () => {
  const lines: Line[] = Array.from({ length: 60 }, (_, index) => ({ pid: SPEAKERS.A, text: `Sentence number ${index} says something quite ordinary about the topic here.` }));
  const { words } = script(lines);
  const sentences = splitSentences(words);
  const part = (from: number, to: number) => ({ s: (sentences[from] as { s: number }).s, e: (sentences[to] as { e: number }).e });
  const clip: ClipSuggestion = { id: segmentsId([part(30, 32), part(5, 7)]), ...segmentsBounds([part(30, 32), part(5, 7)]), score: 8, reasons: ["agent", "compilation"], title: "Written by the model", speakers: [SPEAKERS.A], source: "agent", segments: [part(30, 32), part(5, 7)] };

  it("reads a plain clip as one segment and a compilation as its list", () => {
    expect(clipSegments({ s: 1, e: 5 })).toEqual([{ s: 1, e: 5 }]);
    expect(clipSegments(clip)).toEqual(clip.segments);
    expect(clipLengthMs(clip)).toBe(segmentsLengthMs(clip.segments as { s: number; e: number }[]));
  });

  it("moves the in point of the second excerpt only, keeps the order and the model's title, and gives it a new id", () => {
    const next = adjustClip(clip, words, { sMs: (sentences[4] as { s: number }).s }, 1);
    expect(next.segments?.[0]).toEqual(part(30, 32));
    expect((next.segments?.[1] as { s: number }).s).toBeLessThan(part(5, 7).s);
    expect(next.title).toBe("Written by the model");
    expect(next.id).not.toBe(clip.id);
    expect(next).toMatchObject(segmentsBounds(next.segments as { s: number; e: number }[]));
  });

  it("does not move an excerpt over another one of the same short", () => {
    const two: ClipSuggestion = { ...clip, segments: [part(30, 32), part(25, 29)] };
    // out point of the second excerpt later, into the first: refused, nothing changes
    expect(adjustClip(two, words, { eMs: (sentences[31] as { e: number }).e }, 1)).toBe(two);
    // a move that stays clear of the first excerpt goes through
    const moved = adjustClip(two, words, { sMs: (sentences[24] as { s: number }).s }, 1);
    expect(moved.segments?.[1]?.s).toBe((sentences[24] as { s: number }).s);
  });

  it("shows the excerpts of a compilation one after another in the order of the short", () => {
    const text = clipText(words, clip, (pid) => pid);
    expect(text.indexOf("number 30")).toBeLessThan(text.indexOf("number 5 "));
    expect(text).toContain("…");
  });
});

describe("excerpt pieces", () => {
  it("groups the pieces an edit made of an excerpt, drops an excerpt that lies in a cut, and keeps the order", () => {
    const edl = { removed: [{ s: 26_000, e: 27_000 }, { s: 40_000, e: 50_000 }] };
    const out = excerptPieces([{ s: 20_000, e: 30_000 }, { s: 41_000, e: 45_000 }, { s: 2000, e: 5000 }], edl);
    expect(out.pieces).toEqual([{ s: 20_000, e: 26_000 }, { s: 27_000, e: 30_000 }, { s: 2000, e: 5000 }]);
    expect(out.sizes).toEqual([2, 1]);
  });

  it("only overlaps the joins between excerpts when the words are placed", () => {
    const words = [{ t: "a", s: 21_000, e: 21_400 }, { t: "b", s: 28_000, e: 28_400 }, { t: "c", s: 3000, e: 3400 }].map((word) => ({ ...word, src: "s", pid: "p" }));
    const pieces = [{ s: 20_000, e: 26_000 }, { s: 27_000, e: 30_000 }, { s: 2000, e: 5000 }];
    // the cut between the first two pieces overlaps nothing; the join before the third piece (the second excerpt) overlaps by 300 ms
    const placed = wordsOnSegments(words, pieces, 300, [2, 1]);
    expect(placed.map((word) => word.s)).toEqual([1000, 7000, 8700 + 1000]);
    // the same pieces as three excerpts overlap at both joins, as before
    expect(wordsOnSegments(words, pieces, 300).map((word) => word.s)).toEqual([1000, 6700, 9400]);
  });
});

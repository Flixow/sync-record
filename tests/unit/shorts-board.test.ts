import { describe, expect, it } from "vitest";
import type { ClipProject } from "../../src/shared/clips.js";
import { DEFAULT_SHORT_STYLE, type ShortStyle } from "../../src/shared/effects.js";
import type { TranscriptWord } from "../../src/shared/transcript.js";
import { AUDIO_CLIP_PRESET } from "../../src/web/lib/shorts-model.js";
import { countsOf, inFilter, moveEdge, normalizeStyle, pluralForm, previewEffectsOf, requestOfProposal, requestOfSaved, styleIdOf, withFragments, withStyle } from "../../src/web/lib/shorts-board.js";

/** One word every half second, each 400 ms long: 0-400, 500-900, ... 19500-19900. */
const words: TranscriptWord[] = Array.from({ length: 40 }, (_, index) => ({ t: `w${index}`, s: index * 500, e: index * 500 + 400, src: "a", pid: "p1" }));
const base: ShortStyle = { ...DEFAULT_SHORT_STYLE };
const clip: ClipProject = { id: "c1", parentSid: "s", s: 5000, e: 15_000, preset: "vertical-1080p30", name: "Our first episode", hook: "A hook" };

describe("the named styles", () => {
  it("names the four combinations and calls any other one custom", () => {
    for (const id of ["none", "clean", "dynamic", "endcard"] as const) expect(styleIdOf(withStyle(base, id), true)).toBe(id);
    expect(styleIdOf({ ...withStyle(base, "clean"), pushIn: true }, true)).toBeNull();
    expect(styleIdOf({ ...withStyle(base, "dynamic"), progressBar: false }, true)).toBeNull();
  });

  it("does not compare the joins of a short of one stretch", () => {
    const oneJoin: ShortStyle = { ...withStyle(base, "dynamic"), transitions: "cut" };
    expect(styleIdOf(oneJoin, false)).toBe("dynamic");
    expect(styleIdOf(oneJoin, true)).toBeNull();
  });

  it("keeps the caption preset and the new options when a style is picked", () => {
    const picked = withStyle({ ...base, captions: "pop", accent: "#4ADE80", hookSeconds: 3, audioFade: true, captionPosition: "top" }, "dynamic");
    expect(picked).toMatchObject({ captions: "pop", accent: "#4ADE80", hookSeconds: 3, audioFade: true, captionPosition: "top", hookCard: true, pushIn: true, progressBar: true, endCard: false, transitions: "slide" });
  });

  it("drops the end card's line with the end card", () => {
    expect(normalizeStyle({ ...base, endCard: false, endLine: "Watch it" }).endLine).toBeUndefined();
    expect(normalizeStyle({ ...base, endCard: true, endLine: "Watch it" }).endLine).toBe("Watch it");
    expect(withStyle({ ...base, endCard: true, endLine: "Watch it" }, "clean").endLine).toBeUndefined();
    expect(withStyle({ ...base, endCard: true, endLine: "Watch it" }, "endcard").endLine).toBe("Watch it");
  });
});

describe("moveEdge", () => {
  const one = [{ s: 5000, e: 15_000 }];

  it("moves the start to the start of the nearest word and keeps the end", () => {
    const move = moveEdge(one, words, "s", 7_130);
    expect(move).toEqual({ ok: true, fragments: [{ s: 7000, e: 15_000 }], index: 0, changed: true });
  });

  it("moves the end to the end of the nearest word", () => {
    const move = moveEdge(one, words, "e", 12_050);
    expect(move).toEqual({ ok: true, fragments: [{ s: 5000, e: 11_900 }], index: 0, changed: true });
  });

  it("says nothing changed when the edge is already on that word", () => {
    const move = moveEdge(one, words, "s", 5_010);
    expect(move).toMatchObject({ ok: true, changed: false });
  });

  it("refuses a fragment under two seconds", () => {
    expect(moveEdge(one, words, "s", 14_000)).toEqual({ ok: false, reason: "start_late" });
    expect(moveEdge(one, words, "e", 5_900)).toEqual({ ok: false, reason: "end_early" });
  });

  it("moves the fragment nearest to the moment, and refuses to run into the next one", () => {
    const two = [
      { s: 2000, e: 6000 },
      { s: 9000, e: 14_000 },
    ];
    expect(moveEdge(two, words, "e", 12_500)).toMatchObject({ ok: true, index: 1, fragments: [two[0], { s: 9000, e: 12_400 }] });
    expect(moveEdge(two, words, "s", 4_000)).toMatchObject({ ok: true, index: 0, fragments: [{ s: 4000, e: 6000 }, two[1]] });
    // fragments are kept apart by the page; a list that already overlaps cannot be made worse
    const touching = [
      { s: 2000, e: 8000 },
      { s: 6000, e: 14_000 },
    ];
    expect(moveEdge(touching, words, "e", 7_000)).toEqual({ ok: false, reason: "overlap" });
  });

  it("needs words", () => {
    expect(moveEdge(one, [], "s", 7_000)).toEqual({ ok: false, reason: "no_words" });
  });
});

describe("withFragments", () => {
  it("keeps the id and the other fields, and uses excerpts only for more than one", () => {
    const moved = withFragments({ ...clip, segments: [{ s: 5000, e: 8000 }, { s: 10_000, e: 15_000 }] }, [{ s: 6000, e: 15_000 }]);
    expect(moved).toMatchObject({ id: "c1", s: 6000, e: 15_000, name: "Our first episode", hook: "A hook" });
    expect(moved.segments).toBeUndefined();
    const split = withFragments(clip, [
      { s: 5000, e: 8000 },
      { s: 10_000, e: 15_000 },
    ]);
    expect(split).toMatchObject({ id: "c1", s: 5000, e: 15_000, segments: [{ s: 5000, e: 8000 }, { s: 10_000, e: 15_000 }] });
  });
});

describe("the list", () => {
  it("groups the states for the filters", () => {
    expect(countsOf(["proposal", "proposal", "approved", "queued", "rendering", "failed", "deleted", "done"])).toEqual({ all: 8, proposal: 2, work: 5, done: 1 });
    expect(inFilter("approved", "work")).toBe(true);
    expect(inFilter("done", "work")).toBe(false);
    expect(inFilter("proposal", "work")).toBe(false);
    expect(inFilter("done", "all")).toBe(true);
  });

  it("picks the plural form of the page's language", () => {
    expect([1, 2, 4, 5, 12, 22, 25].map((count) => pluralForm("pl", count))).toEqual(["one", "few", "few", "many", "many", "few", "many"]);
    expect([1, 2, 5].map((count) => pluralForm("en", count))).toEqual(["one", "many", "many"]);
  });
});

describe("what the preview is asked to draw", () => {
  it("follows the stored choices", () => {
    const styled: ClipProject = { ...clip, style: { ...base, captions: "pop", pushIn: true, endCard: true, endLine: "Watch it all", captionPosition: "center", accent: "#60A5FA", hookSeconds: 3 } };
    expect(previewEffectsOf(styled, "fallback", false)).toMatchObject({ transitions: "cut", pushIn: true, hookMs: 3000, captionPosition: "center", accent: "#60A5FA", endCard: { title: "Our first episode", line: "Watch it all" } });
    expect(previewEffectsOf(clip, "fallback", false)).toMatchObject({ pushIn: false, endCard: null, hookMs: 2000, captionPosition: null, accent: null });
  });

  it("asks for the excerpts, the hook and the caption preset of a saved short", () => {
    const parts = [{ s: 5000, e: 15_000 }];
    const request = requestOfSaved({ ...clip, style: { ...base, captions: "karaoke-pop" } }, parts, words, true, "line");
    expect(request).toMatchObject({ segments: parts, hook: "A hook", captionStyle: "karaoke-pop" });
    expect(request.key).toBe("c1|5000-15000");
    expect(requestOfSaved(clip, parts, words, true, "line").captionStyle).toBe("clean");
    expect(requestOfSaved(clip, parts, words, false, "line").captionStyle).toBeNull();
    expect(requestOfSaved({ ...clip, style: { ...base, captions: "off" } }, parts, words, true, "line").captionStyle).toBeNull();
  });

  it("shows the hook the person is typing, and none when the card is off or the text is empty", () => {
    const parts = [{ s: 5000, e: 15_000 }];
    expect(requestOfSaved(clip, parts, words, true, "line", "Typed hook").hook).toBe("Typed hook");
    expect(requestOfSaved(clip, parts, words, true, "line", "   ").hook).toBeNull();
    expect(requestOfSaved({ ...clip, style: { ...base, hookCard: false } }, parts, words, true, "line").hook).toBeNull();
  });

  it("draws nothing over an audio-only short", () => {
    const request = requestOfSaved({ ...clip, preset: AUDIO_CLIP_PRESET }, [{ s: 5000, e: 15_000 }], words, true, "line");
    expect(request).toMatchObject({ hook: null, captionStyle: null });
  });

  it("asks for a proposal with its opening line and the default captions once there is a transcript", () => {
    const parts = [{ s: 5000, e: 15_000 }];
    expect(requestOfProposal("p1", parts, words, " Opening line ", true, "clean")).toMatchObject({ key: "p1|5000-15000", hook: "Opening line", captionStyle: "clean" });
    expect(requestOfProposal("p1", parts, words, "", false, "clean")).toMatchObject({ hook: null, captionStyle: null });
  });
});

import { describe, expect, it } from "vitest";
import { captionBoxes, captionStyleById, layoutCaptions } from "../../src/shared/captions.js";
import { safeArea, insideRect } from "../../src/shared/safe-area.js";
import { wordsOnSegments } from "../../src/shared/segments.js";
import { PUSH_IN_END, TRANSITION_MS } from "../../src/shared/effects.js";
import { buildOverlayModel, captionStyleFor, eventAt, excerptSpans, hookVisible, locate, NO_PREVIEW_EFFECTS, projectTime, pushInScale, SHORT_CANVAS, segmentsLength, shortTime, transitionProgress } from "../../src/web/views/caption-overlay.js";
import { script } from "../support/talk.js";

const words = script([
  { pid: "p1", text: "The new model reads the whole file before it answers anything." },
  { pid: "p1", text: "Most of the time the slow part is the disk and not the network." },
  { pid: "p1", text: "We moved the cache next to the database and the latency dropped." },
]).words;
const sentenceEnds = words.flatMap((word, index) => (word.t.endsWith(".") ? [index] : []));
const range = (from: number, to: number) => ({ s: words[from]?.s ?? 0, e: (words[to]?.e ?? 0) + 50 });

describe("the preview overlay", () => {
  const segments = [range((sentenceEnds[1] ?? 0) + 1, sentenceEnds[2] ?? 0), range(0, sentenceEnds[0] ?? 0)];

  it("maps the project time to the time of the short, segment by segment in playing order", () => {
    const first = segments[0] as { s: number; e: number };
    const second = segments[1] as { s: number; e: number };
    expect(shortTime(segments, first.s)).toBe(0);
    expect(shortTime(segments, first.s + 700)).toBe(700);
    expect(shortTime(segments, second.s + 300)).toBe(first.e - first.s + 300);
    expect(shortTime(segments, first.s - 1)).toBeNull();
    expect(locate(segments, second.s + 1)?.index).toBe(1);
  });

  it("is the layout that burns the captions in, over the words of the segments", () => {
    const model = buildOverlayModel(words, segments, "clean", "A hook");
    const style = captionStyleById("clean");
    if (!style) throw new Error("no clean style");
    expect(model.events).toEqual(layoutCaptions(wordsOnSegments(words, segments), SHORT_CANVAS, style));
    expect(model.placements.map((placement) => placement.rect)).toEqual(captionBoxes(model.events, SHORT_CANVAS, style));
    // every caption sits inside the safe area of a 9:16 short
    for (const placement of model.placements) expect(insideRect(placement.rect, safeArea(SHORT_CANVAS))).toBe(true);
  });

  it("picks the event on screen at a time of the short, and none in a gap", () => {
    const model = buildOverlayModel(words, segments, "clean", null);
    const event = model.events[1];
    if (!event) throw new Error("expected two events");
    expect(eventAt(model.events, event.s + 1)).toBe(1);
    expect(eventAt(model.events, -5)).toBe(-1);
    expect(eventAt(model.events, (model.events.at(-1)?.e ?? 0) + 1)).toBe(-1);
  });

  it("draws nothing without a caption style, and no hook card for an empty hook", () => {
    const model = buildOverlayModel(words, segments, null, "  ");
    expect(model.events).toEqual([]);
    expect(model.hook).toBeNull();
  });
});

describe("the effects the preview draws", () => {
  // excerpt 1 is two pieces of 6 s and 3 s (an edit of the episode removed a stretch of it), excerpt 2 is one piece of 3 s
  const pieces = [{ s: 20_000, e: 26_000 }, { s: 27_000, e: 30_000 }, { s: 2000, e: 5000 }];
  const spans = excerptSpans(pieces, [2, 1]);

  it("knows where each excerpt starts on the timeline of the short, whatever the pieces", () => {
    expect(spans).toEqual({ starts: [0, 9000], lengths: [9000, 3000], total: 12_000 });
  });

  it("has a transition only at the join between excerpts, never at the cut inside one", () => {
    expect(transitionProgress(spans, "crossfade", 6000)).toBeNull();
    expect(transitionProgress(spans, "crossfade", 6100)).toBeNull();
    expect(transitionProgress(spans, "crossfade", 9000)).toBeCloseTo(0.5, 5);
    expect(transitionProgress(spans, "crossfade", 9000 - TRANSITION_MS.crossfade / 2)).toBe(0);
    expect(transitionProgress(spans, "slide", 9000 + 10)).toBeGreaterThan(0.5);
    expect(transitionProgress(spans, "crossfade", 8000)).toBeNull();
    expect(transitionProgress(spans, "cut", 9000)).toBeNull();
  });

  it("restarts the push-in at each excerpt, not at a cut inside one", () => {
    expect(pushInScale(spans, 0)).toBe(1);
    // the cut at 6 s is inside excerpt 1: the zoom just goes on growing across it
    expect(pushInScale(spans, 5999)).toBeLessThan(pushInScale(spans, 6001));
    expect(pushInScale(spans, 6001)).toBeCloseTo(1 + (PUSH_IN_END - 1) * (6001 / 9000), 5);
    expect(pushInScale(spans, 8999)).toBeCloseTo(PUSH_IN_END, 2);
    expect(pushInScale(spans, 9000)).toBe(1);
    expect(pushInScale(spans, 12_000)).toBeCloseTo(PUSH_IN_END, 5);
  });

  it("carries the chosen effects in the model, and none when none is chosen", () => {
    const none = buildOverlayModel(words, [range(0, 1)], "clean", null);
    expect(none.effects).toEqual({ transitions: "cut", pushIn: false, progressBar: false, endCard: null, hookMs: 2000, captionPosition: null, accent: null });
    const some = buildOverlayModel(words, pieces, "pop", "A hook", { transitions: "slide", pushIn: true, progressBar: true, endCard: { title: "T", line: "L" }, hookMs: 2000, captionPosition: null, accent: null }, [2, 1]);
    expect(some.effects).toMatchObject({ transitions: "slide", pushIn: true, progressBar: true, endCard: { title: "T" } });
    expect(some.sizes).toEqual([2, 1]);
    expect(some.style?.pop).toBe(true);
  });
});

describe("the options of a short the preview draws", () => {
  const segments = [range(0, sentenceEnds[0] ?? 0)];

  it("lays the captions where the short says: top, middle or bottom of the safe area, whatever the preset", () => {
    const at = (position: "top" | "center" | "bottom" | null) => buildOverlayModel(words, segments, "clean", null, { ...NO_PREVIEW_EFFECTS, captionPosition: position });
    const top = at("top");
    const middle = at("center");
    const bottom = at("bottom");
    const preset = at(null);
    const safe = safeArea(SHORT_CANVAS);
    expect(top.events).toEqual(bottom.events);
    for (const [index, place] of top.placements.entries()) {
      expect(place.rect.y).toBe(safe.y);
      const centre = (middle.placements[index]?.rect.y ?? 0) + (middle.placements[index]?.rect.h ?? 0) / 2;
      expect(Math.abs(centre - (safe.y + safe.h / 2))).toBeLessThanOrEqual(1);
      const low = bottom.placements[index]?.rect;
      expect((low?.y ?? 0) + (low?.h ?? 0)).toBe(safe.y + safe.h);
    }
    // "clean" sits at the bottom by itself: no choice is the same as choosing the bottom
    expect(preset.placements).toEqual(bottom.placements);
    // the render burns in the same placements the preview draws
    const style = captionStyleFor("clean", { captionPosition: "top", accent: null });
    if (!style) throw new Error("no clean style");
    expect(top.placements.map((place) => place.rect)).toEqual(captionBoxes(top.events, SHORT_CANVAS, style));
    for (const place of top.placements) expect(insideRect(place.rect, safe)).toBe(true);
  });

  it("gives the spoken word the accent colour, or the preset's own colour without one", () => {
    expect(buildOverlayModel(words, segments, "pop", null, { ...NO_PREVIEW_EFFECTS, accent: "#60A5FA" }).style?.highlight).toBe("#60A5FA");
    expect(buildOverlayModel(words, segments, "pop", null).style?.highlight).toBe(captionStyleById("pop")?.highlight);
    expect(captionStyleFor("no-such-style", { captionPosition: null, accent: null })).toBeNull();
  });

  it("keeps the hook card for the length the short chose", () => {
    const model = buildOverlayModel(words, segments, "clean", "A hook", { ...NO_PREVIEW_EFFECTS, hookMs: 3000 });
    expect(hookVisible(model, 0)).toBe(true);
    expect(hookVisible(model, 2999)).toBe(true);
    expect(hookVisible(model, 3000)).toBe(false);
    const short = buildOverlayModel(words, segments, "clean", "A hook");
    expect(hookVisible(short, 1999)).toBe(true);
    expect(hookVisible(short, 2000)).toBe(false);
    expect(hookVisible(buildOverlayModel(words, segments, "clean", null), 0)).toBe(false);
  });

  it("carries the end card line the short chose into the model", () => {
    const model = buildOverlayModel(words, segments, "clean", null, { ...NO_PREVIEW_EFFECTS, endCard: { title: "Episode", line: "Pełny odcinek w opisie" } });
    expect(model.effects.endCard).toEqual({ title: "Episode", line: "Pełny odcinek w opisie" });
  });
});

describe("the time of a short on the project timeline", () => {
  const parts = [{ s: 20_000, e: 26_000 }, { s: 2000, e: 5000 }];

  it("is the inverse of the short time, segment by segment", () => {
    expect(segmentsLength(parts)).toBe(9000);
    expect(projectTime(parts, 0)).toEqual({ index: 0, ms: 20_000 });
    expect(projectTime(parts, 5999)).toEqual({ index: 0, ms: 25_999 });
    expect(projectTime(parts, 6000)).toEqual({ index: 1, ms: 2000 });
    expect(projectTime(parts, 7500)).toEqual({ index: 1, ms: 3500 });
    for (const at of [0, 1234, 6000, 8999]) {
      const found = projectTime(parts, at);
      expect(shortTime(parts, found?.ms ?? -1)).toBe(at);
    }
  });

  it("puts a time past the end just inside the last segment, and a negative one at the start", () => {
    expect(projectTime(parts, 9000)).toEqual({ index: 1, ms: 4999 });
    expect(projectTime(parts, 99_999)).toEqual({ index: 1, ms: 4999 });
    expect(projectTime(parts, -50)).toEqual({ index: 0, ms: 20_000 });
    expect(projectTime([], 10)).toBeNull();
  });
});

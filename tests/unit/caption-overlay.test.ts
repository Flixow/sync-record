import { describe, expect, it } from "vitest";
import { captionBoxes, captionStyleById, layoutCaptions } from "../../src/shared/captions.js";
import { safeArea, insideRect } from "../../src/shared/safe-area.js";
import { wordsOnSegments } from "../../src/shared/segments.js";
import { buildOverlayModel, eventAt, locate, SHORT_CANVAS, shortTime } from "../../src/web/views/caption-overlay.js";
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

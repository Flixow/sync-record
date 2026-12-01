// The hand-off of the full edit of a short: the cases of the contract, without any renderer or ffmpeg.

import { describe, expect, it } from "vitest";
import type { ClipProject } from "../../src/shared/clips.js";
import { DEFAULT_SHORT_STYLE } from "../../src/shared/effects.js";
import type { TranscriptWord } from "../../src/shared/transcript.js";
import { buildHandoff, mapCaptionStyle, mapTransition, storedOptionsOf, studioOptions, studioSegments, wordsInside } from "../../src/server/post/studio-handoff.js";
import type { JobFailure } from "../../src/server/post/jobs.js";

const BRAND = { name: "Show", callToAction: "Watch the episode", accent: "#F4B860", background: "#0D0D10" };
const word = (t: string, s: number, e: number): TranscriptWord => ({ t, s, e, pid: "p1", src: "p1-audio" });
const clip = (extra: Partial<ClipProject> = {}): ClipProject => ({ id: "clip-x", parentSid: "s", s: 1000, e: 9000, preset: "vertical-1080p30", name: "A short", ...extra });
const FRAME = 1000 / 30;
const onGrid = (ms: number): boolean => Math.abs((ms * 30) / 1000 - Math.round((ms * 30) / 1000)) < 0.01;

describe("the segments of a short", () => {
  it("a single moment is one segment, and a compilation keeps its playing order", () => {
    expect(studioSegments(clip(), { removed: [] }, 60_000)).toEqual([{ s: 1000, e: 9000 }].map((r) => ({ s: Math.round(r.s / FRAME) * FRAME, e: Math.round(r.e / FRAME) * FRAME })));
    const order = studioSegments(clip({ segments: [{ s: 40_000, e: 44_000 }, { s: 2000, e: 6000 }] }), { removed: [] }, 60_000);
    expect(order.map((r) => Math.round(r.s))).toEqual([40_000, 2000]);
  });

  it("never crosses a removed range: a cut inside an excerpt makes two segments, a cut over a whole excerpt drops it", () => {
    const edl = { removed: [{ s: 3000, e: 4000 }, { s: 20_000, e: 30_000 }] };
    const parts = studioSegments(clip({ segments: [{ s: 1000, e: 6000 }, { s: 21_000, e: 25_000 }, { s: 40_000, e: 42_000 }] }), edl, 60_000);
    expect(parts.map((r) => [Math.round(r.s), Math.round(r.e)])).toEqual([[1000, 3000], [4000, 6000], [40_000, 42_000]]);
  });

  it("lies on the 30 fps grid whatever the frame rate the times came from", () => {
    // 25 fps frame boundaries (40 ms) are not all on the 30 fps grid
    const parts = studioSegments(clip({ s: 1040, e: 5080 }), { removed: [] }, 60_000);
    for (const part of parts) {
      expect(onGrid(part.s)).toBe(true);
      expect(onGrid(part.e)).toBe(true);
    }
    expect(Math.abs((parts[0] as { e: number }).e - (parts[0] as { s: number }).s - 4040)).toBeLessThanOrEqual(FRAME);
  });

  it("is refused with a reason when the composition cannot take it", () => {
    const base = { clip: clip(), words: [], options: studioOptions(clip(), {}, undefined), brand: BRAND };
    expect(() => buildHandoff({ ...base, kept: [] })).toThrow(expect.objectContaining({ reason: "everything_removed" }) as JobFailure);
    expect(() => buildHandoff({ ...base, kept: Array.from({ length: 7 }, (_, i) => ({ s: i * 3000, e: i * 3000 + 2000 })) })).toThrow(expect.objectContaining({ reason: "too_many_segments" }) as JobFailure);
  });
});

describe("the hand-off", () => {
  const kept = [{ s: 1000, e: 4000 }, { s: 10_000, e: 12_000 }];
  it("carries the title, the hook, the media offsets that cancel the in points, the brand and the switches", () => {
    const handoff = buildHandoff({ clip: clip({ hook: "  Listen  " }), kept, words: [], options: studioOptions(clip(), {}, undefined), brand: BRAND });
    expect(handoff).toMatchObject({ version: 1, fps: 30, title: "A short", hook: "Listen", brand: BRAND, card3d: true, captionStyle: "pop", transition: { kind: "cut" } });
    expect(handoff.effects).toEqual({ hookCard: true, pushIn: false, progressBar: false, endCard: true });
    expect(handoff.segments.map((s) => s.media)).toEqual(["segment-1.mp4", "segment-2.mp4"]);
    for (const segment of handoff.segments) expect(segment.s + segment.mediaOffsetMs).toBe(0);
  });

  it("uses the stored hook text, the short's name when none was stored, and no hook card when the text is empty", () => {
    const options = (c: ClipProject) => studioOptions(c, storedOptionsOf(c), undefined);
    const named = buildHandoff({ clip: clip(), kept, words: [], options: options(clip()), brand: BRAND });
    expect(named.hook).toBe("A short");
    expect(named.effects.hookCard).toBe(true);
    const none = clip({ hook: "" });
    const bare = buildHandoff({ clip: none, kept, words: [], options: options(none), brand: BRAND });
    expect("hook" in bare).toBe(false);
    expect(bare.effects.hookCard).toBe(false);
  });

  it("sends only the words whose middle lies inside a segment", () => {
    const words = [word("before", 100, 400), word("in1", 1200, 1600), word("edge", 3500, 4300), word("gap", 5000, 5400), word("in2", 10_100, 10_500), word("after", 12_000, 12_400)];
    expect(wordsInside(words, kept).map((w) => w.t)).toEqual(["in1", "edge", "in2"]);
    expect(buildHandoff({ clip: clip(), kept, words, options: studioOptions(clip(), {}, undefined), brand: BRAND }).words.map((w) => w.t)).toEqual(["in1", "edge", "in2"]);
  });

  it("sends no words when the captions are off on the short", () => {
    const handoff = buildHandoff({ clip: clip(), kept, words: [word("in1", 1200, 1600)], options: studioOptions(clip(), { style: { ...DEFAULT_SHORT_STYLE, captions: "off" } }, undefined), brand: BRAND });
    expect(handoff.words).toEqual([]);
  });
});

describe("the options", () => {
  it("maps SyncRecord's caption presets to the composition's two: only the karaoke preset sweeps", () => {
    expect(["clean", "bold-box", "minimal", "pop", "something-new", undefined].map((id) => mapCaptionStyle(id))).toEqual(["pop", "pop", "pop", "pop", "pop", "pop"]);
    expect(mapCaptionStyle("karaoke-pop")).toBe("karaoke");
  });

  it("maps the transitions: slide is the whip pan, with the ffmpeg render's nominal length", () => {
    expect(mapTransition("cut")).toMatchObject({ kind: "cut" });
    expect(mapTransition("crossfade")).toEqual({ kind: "crossfade", durationMs: 300 });
    expect(mapTransition("slide")).toEqual({ kind: "whip", durationMs: 250 });
    expect(mapTransition(undefined).kind).toBe("cut");
  });

  it("honours the style stored with the short, and falls back to the full edit's defaults for a short saved without one", () => {
    expect(storedOptionsOf(clip())).toEqual({});
    expect(studioOptions(clip(), {}, undefined)).toMatchObject({ captionStyle: "pop", captionsOff: false, effects: { hookCard: true, pushIn: false, progressBar: false, endCard: true }, transition: { kind: "cut" } });
    const stored = storedOptionsOf({ ...clip(), style: { hookCard: false, captions: "karaoke-pop", transitions: "crossfade", pushIn: false, progressBar: true, endCard: true } });
    expect(studioOptions(clip(), stored, undefined)).toMatchObject({ captionStyle: "karaoke", effects: { hookCard: false, pushIn: false, progressBar: true, endCard: true }, transition: { kind: "crossfade" } });
    // the 3D end card is what the full edit adds: drawn with the request's 3D card, the stored end card choice decides without it
    expect(studioOptions(clip(), { style: DEFAULT_SHORT_STYLE }, true).effects.endCard).toBe(true);
    expect(studioOptions(clip(), { style: DEFAULT_SHORT_STYLE }, false).effects.endCard).toBe(false);
    expect(studioOptions(clip(), { style: { ...DEFAULT_SHORT_STYLE, endCard: true } }, false).effects.endCard).toBe(true);
    // a stored value that cannot be honoured is ignored, not trusted
    expect(storedOptionsOf({ ...clip(), style: { transitions: "wipe" } } as unknown as ClipProject)).toEqual({});
  });

  it("switches the 3D card off by the request, which leaves the end card to the stored choice", () => {
    expect(studioOptions(clip(), {}, undefined).card3d).toBe(true);
    expect(studioOptions(clip(), {}, true).card3d).toBe(true);
    expect(studioOptions(clip(), {}, false).card3d).toBe(false);
    expect(studioOptions(clip(), { style: { ...DEFAULT_SHORT_STYLE, endCard: false } }, undefined).card3d).toBe(true);
  });
});

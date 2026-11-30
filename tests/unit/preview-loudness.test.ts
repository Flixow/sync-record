import { describe, expect, it } from "vitest";
import { parseMeasuredLufs, previewGainDb, PREVIEW_MAX_GAIN_DB, PREVIEW_MIN_GAIN_DB, PREVIEW_SILENCE_LUFS } from "../../src/server/post/preview-loudness.js";

describe("previewGainDb", () => {
  it("leaves silence and unmeasurable mixes alone", () => {
    expect(previewGainDb(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(previewGainDb(Number.NaN)).toBe(0);
    expect(previewGainDb(PREVIEW_SILENCE_LUFS)).toBe(0); // the boundary itself is still silence
    expect(previewGainDb(-95)).toBe(0);
  });

  it("lifts a quiet mix to the target, up to the ceiling", () => {
    expect(previewGainDb(-26)).toBe(10);
    expect(previewGainDb(-31.04)).toBe(15); // rounded to 0.1 dB
    expect(previewGainDb(-46)).toBe(PREVIEW_MAX_GAIN_DB); // would need 30 exactly
    expect(previewGainDb(-69.9)).toBe(PREVIEW_MAX_GAIN_DB); // would need 53.9: capped
  });

  it("does nothing inside the dead band around the target", () => {
    expect(previewGainDb(-16)).toBe(0);
    expect(previewGainDb(-16.4)).toBe(0);
    expect(previewGainDb(-15.6)).toBe(0);
    expect(previewGainDb(-16.5)).toBe(0.5); // the band is open at 0.5 dB
  });

  it("brings a hot mix back, but never by more than the floor", () => {
    expect(previewGainDb(-10)).toBe(-6);
    expect(previewGainDb(-1)).toBe(PREVIEW_MIN_GAIN_DB);
  });
});

describe("parseMeasuredLufs", () => {
  it("reads input_i from the loudnorm JSON among other log lines", () => {
    const log = `[Parsed_loudnorm_0 @ 0x1] \n{\n\t"input_i" : "-27.31",\n\t"input_tp" : "-9.10"\n}\n`;
    expect(parseMeasuredLufs(log)).toBeCloseTo(-27.31, 5);
  });

  it("gives NaN for -inf, a missing block and garbage", () => {
    expect(parseMeasuredLufs('{ "input_i" : "-inf" }')).toBeNaN();
    expect(parseMeasuredLufs("no json here")).toBeNaN();
    expect(parseMeasuredLufs('{ "input_i" : }')).toBeNaN();
  });
});

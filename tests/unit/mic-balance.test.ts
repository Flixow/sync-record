import { describe, expect, it } from "vitest";
import { boostLevels, boostsDb, dropNoiseSegments, MAX_BOOST_DB, referenceDb } from "../../src/shared/mic-balance.js";
import { detectSpeech } from "../../src/shared/vad.js";
import { planScenes, DEFAULT_SCENE_PARAMS } from "../../src/shared/scenes.js";

const FRAMES = 50 * 60;
function track(speech: [number, number][], loud: number, floor: number): Int8Array {
  const levels = new Int8Array(FRAMES).fill(floor);
  for (const [from, to] of speech) levels.fill(loud, from * 50, to * 50);
  return levels;
}

describe("mic balance", () => {
  const daniel = track([[2, 8], [14, 20]], -20, -64);
  const michal = track([[8, 14], [20, 26]], -62, -88);

  it("lifts a microphone far under the loudest one, and leaves the others alone", () => {
    expect(boostsDb([daniel, michal])).toEqual([0, 42]);
    expect(boostsDb([daniel, track([[8, 14]], -26, -70)])).toEqual([0, 0]);
    expect(boostsDb([daniel, track([], -70, -70)])).toEqual([0, 0]);
    expect(boostsDb([daniel, track([[8, 14]], -90, -100)])[1]).toBeLessThanOrEqual(MAX_BOOST_DB);
  });

  it("lets the scene planner see the quiet speaker only after the lift", () => {
    const main = (a: Int8Array, b: Int8Array) => planScenes([{ id: "cam", levels: a }, { id: "card", levels: b }], 60_000, DEFAULT_SCENE_PARAMS).map((scene) => scene.sources[0]);
    expect(main(daniel, michal)).not.toContain("card");
    const [, boost] = boostsDb([daniel, michal]);
    expect(main(daniel, boostLevels(michal, boost as number))).toContain("card");
  });

  it("keeps the speech of a lifted microphone and drops the bursts of its noise that the lift brought above the voice threshold", () => {
    // Michal: noise at -88 with bursts at -69 (11 dB under his speech at -58), speech at -58, all raw
    const raw = track([[8, 14], [20, 26]], -58, -88);
    for (const second of [2, 4, 30]) raw.fill(-69, second * 50, second * 50 + 40);
    const [, boost] = boostsDb([daniel, raw]);
    const lifted = boostLevels(raw, boost as number);
    const segments = detectSpeech(lifted);
    expect(segments.length).toBe(5); // the voice detection alone sends the three noise bursts as well
    const kept = dropNoiseSegments(segments, lifted, referenceDb(lifted) as number);
    expect(kept.map((segment) => Math.round(segment.startMs / 1000))).toEqual([8, 20]);
  });

  it("keeps a soft word of a lifted microphone that rises and falls, even when it is as quiet as the noise", () => {
    const raw = track([[8, 14]], -58, -88);
    // a quiet stretch of speech: syllables 12 dB under his loud end, 100 ms each, with 100 ms of near silence between them
    for (let frame = 25 * 50; frame < 25 * 50 + 100; frame += 10) {
      raw.fill(-70, frame, frame + 5);
      raw.fill(-80, frame + 5, frame + 10);
    }
    const [, boost] = boostsDb([daniel, raw]);
    const lifted = boostLevels(raw, boost as number);
    const segments = detectSpeech(lifted);
    const kept = dropNoiseSegments(segments, lifted, referenceDb(lifted) as number);
    expect(kept.map((segment) => Math.round(segment.startMs / 1000))).toContain(25);
  });
});

describe("the reference level counts frames that carry signal, not the padding around a late or short track", () => {
  /** A level track of `seconds` of ordinary recording: noise at `floor`, a fifth of it speech whose level rises and falls up to `top`. */
  function recording(seconds: number, top: number, floor = -70): Int8Array {
    const levels = new Int8Array(seconds * 50).fill(floor);
    for (let frame = 0; frame < levels.length; frame++) if (frame % 250 < 50) levels[frame] = top - (frame % 10);
    return levels;
  }
  const pad = (levels: Int8Array, before: number, after: number): Int8Array => {
    const out = new Int8Array(before * 50 + levels.length + after * 50).fill(-100);
    out.set(levels, before * 50);
    return out;
  };
  const daniel = recording(60, -20);

  it("gives the same reference and the same boost to a track with and without padding", () => {
    const michal = recording(20, -36); // 16 dB under Daniel
    const padded = pad(michal, 25, 15); // joined 25 s into the take, left 15 s before its end: 2/3 of the frames are padding
    expect(referenceDb(padded)).toBe(referenceDb(michal));
    expect(boostsDb([daniel, padded])).toEqual(boostsDb([daniel, michal]));
    expect(boostsDb([daniel, padded])[1]).toBe(16);
  });

  it("is the loud end of the track when no frame is padding", () => {
    expect(referenceDb(daniel)).toBe(-20);
  });

  it("has no reference for a track that is all padding, and never lifts it", () => {
    const nothing = new Int8Array(3000).fill(-100);
    expect(referenceDb(nothing)).toBeNull();
    expect(boostsDb([daniel, nothing])).toEqual([0, 0]);
  });

  it("has no reference for a track with only a second or so of signal, and counts it from two seconds on", () => {
    const burst = (seconds: number): Int8Array => pad(recording(seconds, -60, -85), 40, 40);
    expect(referenceDb(burst(1))).toBeNull();
    expect(boostsDb([daniel, burst(1)])).toEqual([0, 0]);
    expect(referenceDb(burst(2))).not.toBeNull();
  });

  it("leaves out the gap between two segments of a microphone, but keeps the short digital silence of a gated one", () => {
    const first = recording(20, -36);
    const second = recording(20, -36);
    const joined = new Int8Array(first.length + 20 * 50 + second.length).fill(-100); // a 20 s gap: the microphone was lost and recorded again
    joined.set(first, 0);
    joined.set(second, first.length + 20 * 50);
    expect(referenceDb(joined)).toBe(referenceDb(first));
    // a noise-gated microphone: exact zeros between 1 s phrases. They are part of the track, so the phrases still stand out from them.
    expect(referenceDb(recording(20, -36, -100))).toBe(-36);
  });
});

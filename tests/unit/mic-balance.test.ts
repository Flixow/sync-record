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

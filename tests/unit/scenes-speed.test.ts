import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SCENE_PARAMS, planScenes, type ActivityTrack, type Scene, type SceneParams } from "../../src/shared/scenes.js";
import { conversationLevels } from "../support/scene-levels.js";

interface GoldenCase {
  name: string;
  speakers: number;
  durationMs: number;
  seed: number;
  screens?: { s: number; e: number }[];
  params: Partial<SceneParams>;
}

/** Scenes of the synthetic conversations as the plan before the linear rewrite made them (S-1160): the rewrite must not move a cut. */
const golden = JSON.parse(readFileSync(new URL("./fixtures/scenes-golden.json", import.meta.url), "utf8")) as { cases: GoldenCase[]; expected: Record<string, Scene[]> };

const tracksOf = (levels: Int8Array[], screens: { s: number; e: number }[] = []): ActivityTrack[] => [
  ...levels.map((track, index): ActivityTrack => ({ id: `cam${index}`, levels: track, kind: "camera" })),
  ...screens.map((range, index): ActivityTrack => ({ id: `screen${index}`, levels: new Int8Array(0), kind: "screen", range })),
];

describe("planScenes on long recordings", () => {
  it.each(golden.cases)("gives the scenes it gave before: $name", (fixture) => {
    const scenes = planScenes(tracksOf(conversationLevels(fixture.speakers, fixture.durationMs, fixture.seed), fixture.screens), fixture.durationMs, { ...DEFAULT_SCENE_PARAMS, ...fixture.params });
    expect(scenes).toEqual(golden.expected[fixture.name]);
  });

  it("plans a 3 h conversation of two people in well under the time that froze the server", () => {
    const durationMs = 3 * 3_600_000;
    const levels = conversationLevels(2, durationMs, 42);
    // one screen shared in three stretches: the plan of every stretch reads the same speech
    const screens = [{ s: 600_000, e: 1_800_000 }, { s: 4_000_000, e: 4_100_000 }, { s: 9_000_000, e: 10_000_000 }];
    for (const rhythm of ["lively", "balanced"] as const) {
      const started = performance.now();
      const scenes = planScenes(tracksOf(levels, screens), durationMs, { ...DEFAULT_SCENE_PARAMS, rhythm, layout: "screen-camera" });
      const elapsed = performance.now() - started;
      expect(scenes.length).toBeGreaterThan(100);
      expect(scenes[0]?.s).toBe(0);
      expect(scenes.at(-1)?.e).toBe(durationMs);
      // the quadratic plan took 20-53 s on the real 3 h take; the linear one takes well under a second on a laptop, the bound leaves CI room
      expect(elapsed).toBeLessThan(4000);
    }
  });
});

import { describe, expect, it } from "vitest";
import { applyOverrides, addOverride, commitPlan, DEFAULT_SCENE_PARAMS, newPlan, newPlanHistory, planScenes, setLook, undoPlan, type ActivityTrack, type Scene } from "../../src/shared/scenes.js";
import { withDefaultLook } from "../../src/server/post/layout-plan.js";

const scene = (s: number, e: number, patch: Partial<Scene> = {}): Scene => ({ s, e, layout: "solo", sources: ["a", "b"], ...patch });
const track = (id: string, speaking: boolean[]): ActivityTrack => ({ id, kind: "camera", levels: Int8Array.from(speaking.map((on) => (on ? -20 : -100))) });

describe("the look of a scene", () => {
  it("is absent from a plan that sets none, so an old plan resolves to the same scenes as before", () => {
    const frames = 1500;
    const tracks = [track("a", Array.from({ length: frames }, (_, i) => i < 750)), track("b", Array.from({ length: frames }, (_, i) => i >= 750))];
    const before = planScenes(tracks, frames * 20, DEFAULT_SCENE_PARAMS);
    expect(before.length).toBeGreaterThan(0);
    for (const item of before) expect("look" in item).toBe(false);
    expect(planScenes(tracks, frames * 20, { ...DEFAULT_SCENE_PARAMS, look: "plain" }).every((item) => item.look === "plain")).toBe(true);
  });

  it("a fragment switch splits the scene and sets the look only there", () => {
    const resolved = applyOverrides([scene(0, 10_000, { look: "studio" })], addOverride(newPlan(), { s: 4000, e: 6000, look: "plain" }).overrides);
    expect(resolved.map((item) => [item.s, item.e, item.look])).toEqual([[0, 4000, "studio"], [4000, 6000, "plain"], [6000, 10_000, "studio"]]);
  });

  it("switching the whole episode drops the looks chosen for fragments, keeps their other changes, and undoes in one step", () => {
    let plan = addOverride(newPlan(), { s: 1000, e: 2000, look: "plain" });
    plan = addOverride(plan, { s: 3000, e: 4000, look: "plain", layout: "side-by-side" });
    const history = commitPlan(newPlanHistory(plan), setLook(plan, "studio"));
    expect(history.present.params.look).toBe("studio");
    expect(history.present.overrides).toEqual([{ s: 3000, e: 4000, layout: "side-by-side" }]);
    const undone = undoPlan(history);
    expect(undone.present).toBe(plan);
    expect(undone.present.params.look).toBeUndefined();
    expect(undone.present.overrides).toHaveLength(2);
  });

  it("choosing what is already chosen changes nothing", () => {
    const plan = setLook(newPlan(), "plain");
    expect(setLook(plan, "plain")).toBe(plan);
  });

  it("defaults to the studio in a project that has one, and leaves a project without one with no look at all", () => {
    expect(withDefaultLook([scene(0, 5000), scene(5000, 9000, { look: "plain" })], true).map((item) => item.look)).toEqual(["studio", "plain"]);
    const plain = [scene(0, 5000), scene(5000, 9000, { layout: "grid" })];
    expect(withDefaultLook(plain, false)).toEqual(plain);
  });

  it("merges neighbours that now look the same, but not across a split the user made", () => {
    const parts = [scene(0, 4000, { look: "studio" }), scene(4000, 9000)];
    expect(withDefaultLook(parts, true)).toHaveLength(1);
    expect(withDefaultLook(parts, true, [4000])).toHaveLength(2);
  });
});

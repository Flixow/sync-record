import { describe, expect, it } from "vitest";
import { layoutCall, SpeakerTracker, trackOrder, type LayoutInput } from "../../src/web/lib/call-layout.js";
import { callTiles, type CallMember, type VideoSource } from "../../src/web/lib/call-model.js";

const source = (): VideoSource => ({ attach: (el) => el, detach: (el) => el });
const member = (identity: string, extra: Partial<CallMember> = {}): CallMember => ({
  identity,
  name: identity,
  local: false,
  micOn: true,
  speaking: false,
  camera: null,
  screen: null,
  ...extra,
});

/** Me (p1), two others, and optionally a screen shared by p3. */
function room(options: { screen?: boolean } = {}): LayoutInput["tiles"] {
  return callTiles([member("p1", { local: true }), member("p2"), member("p3", { screen: options.screen ? source() : null })]);
}

const input = (extra: Partial<LayoutInput> = {}): LayoutInput => ({ tiles: room(), mode: "auto", pinned: null, speaker: null, shareOrder: [], ...extra });

describe("layout", () => {
  it("fills the window with the first other person and floats the rest as picture-in-picture when nobody speaks, shares or pins", () => {
    expect(layoutCall(input())).toEqual({ kind: "focus", main: "p2:camera", strip: ["p1:camera", "p3:camera"], side: "auto", reason: "speaker" });
  });

  it("follows the speaker in the floating layout and never makes your own tile dominant", () => {
    expect(layoutCall(input({ speaker: "p3:camera" }))).toMatchObject({ kind: "focus", main: "p3:camera", strip: ["p1:camera", "p2:camera"], side: "auto" });
    const two = callTiles([member("p1", { local: true }), member("p2")]);
    expect(layoutCall(input({ tiles: two }))).toEqual({ kind: "focus", main: "p2:camera", strip: ["p1:camera"], side: "auto", reason: "speaker" });
  });

  it("makes a shared screen dominant and puts the people in a strip beside it, not floating over the slides", () => {
    const tiles = room({ screen: true });
    expect(layoutCall(input({ tiles, shareOrder: ["p3:screen"] }))).toEqual({
      kind: "focus",
      main: "p3:screen",
      strip: ["p1:camera", "p2:camera", "p3:camera"],
      side: "right",
      reason: "presentation",
    });
  });

  it("lets the latest share dominate and keeps the older one in the strip", () => {
    const tiles = callTiles([member("p1", { local: true }), member("p2", { screen: source() }), member("p3", { screen: source() })]);
    const arrangement = layoutCall(input({ tiles, shareOrder: ["p2:screen", "p3:screen"] }));
    expect(arrangement).toMatchObject({ kind: "focus", main: "p3:screen", reason: "presentation" });
    expect(arrangement.kind === "focus" && arrangement.strip).toContain("p2:screen");
  });

  it("lets a pin win over a shared screen and over the mode", () => {
    const tiles = room({ screen: true });
    expect(layoutCall(input({ tiles, shareOrder: ["p3:screen"], pinned: "p2:camera" }))).toMatchObject({ kind: "focus", main: "p2:camera", reason: "pin" });
    expect(layoutCall(input({ mode: "grid", pinned: "p2:camera" }))).toMatchObject({ kind: "focus", main: "p2:camera", reason: "pin" });
  });

  it("ignores a pin on a tile that is gone", () => {
    expect(layoutCall(input({ mode: "grid", pinned: "p9:camera" })).kind).toBe("grid");
    expect(layoutCall(input({ pinned: "p9:camera" }))).toMatchObject({ kind: "focus", reason: "speaker" });
  });

  it("keeps equal tiles in the grid mode even while somebody shares", () => {
    const tiles = room({ screen: true });
    expect(layoutCall(input({ tiles, mode: "grid", shareOrder: ["p3:screen"] })).kind).toBe("grid");
  });

  it("follows the speaker in the speaker layout, below the picture, and never makes your own tile dominant by default", () => {
    expect(layoutCall(input({ mode: "spotlight", speaker: "p3:camera" }))).toEqual({
      kind: "focus",
      main: "p3:camera",
      strip: ["p1:camera", "p2:camera"],
      side: "bottom",
      reason: "speaker",
    });
    expect(layoutCall(input({ mode: "spotlight" }))).toMatchObject({ main: "p2:camera" });
  });

  it("puts the strip on the right in the sidebar layout", () => {
    expect(layoutCall(input({ mode: "sidebar", speaker: "p2:camera" }))).toMatchObject({ kind: "focus", main: "p2:camera", side: "right" });
  });

  it("has nothing to focus when you are alone", () => {
    const tiles = callTiles([member("p1", { local: true })]);
    expect(layoutCall(input({ tiles, mode: "spotlight" }))).toEqual({ kind: "grid", order: ["p1:camera"] });
  });
});

describe("share order", () => {
  it("keeps the order of the shares that are still there and appends new ones", () => {
    expect(trackOrder([], ["a", "b"])).toEqual(["a", "b"]);
    expect(trackOrder(["a", "b"], ["b", "c"])).toEqual(["b", "c"]);
    expect(trackOrder(["a", "b"], ["c", "b", "a"])).toEqual(["a", "b", "c"]);
  });
});

describe("active speaker", () => {
  it("takes over only after somebody spoke for the whole dwell time", () => {
    const tracker = new SpeakerTracker(1500);
    expect(tracker.update(0, ["a"])).toEqual({ active: null, pendingMs: 1500 });
    expect(tracker.update(1000, ["a"])).toEqual({ active: null, pendingMs: 500 });
    expect(tracker.update(1500, ["a"])).toEqual({ active: "a", pendingMs: null });
  });

  it("does not switch for a cough: a short sound of somebody else changes nothing", () => {
    const tracker = new SpeakerTracker(1500);
    tracker.update(0, ["a"]);
    tracker.update(1500, ["a"]);
    // a stops, b makes a sound for 400 ms and stops: a stays
    expect(tracker.update(2000, ["b"]).active).toBe("a");
    expect(tracker.update(2400, []).active).toBe("a");
    expect(tracker.update(3000, ["b"]).active).toBe("a");
  });

  it("keeps the speaker while they talk, even when somebody else joins in", () => {
    const tracker = new SpeakerTracker(1500);
    tracker.update(0, ["a"]);
    tracker.update(1500, ["a"]);
    expect(tracker.update(5000, ["a", "b"]).active).toBe("a");
    expect(tracker.update(9000, ["a", "b"]).active).toBe("a");
  });

  it("switches when the old speaker is silent and the newcomer keeps talking", () => {
    const tracker = new SpeakerTracker(1500);
    tracker.update(0, ["a"]);
    tracker.update(1500, ["a"]);
    tracker.update(3000, ["b"]);
    expect(tracker.update(4500, ["b"])).toEqual({ active: "b", pendingMs: null });
  });

  it("keeps the last speaker in silence and forgets one whose tile is gone", () => {
    const tracker = new SpeakerTracker(1500);
    tracker.update(0, ["a"]);
    tracker.update(1500, ["a"]);
    expect(tracker.update(8000, []).active).toBe("a");
    tracker.drop("a");
    expect(tracker.update(9000, []).active).toBeNull();
  });
});

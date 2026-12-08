import { describe, expect, it } from "vitest";
import {
  RTT_RISE_MS,
  RTT_WINDOW,
  TRICKLE_MAX,
  TRICKLE_MIN,
  TRICKLE_START,
  TRICKLE_STEP,
  UploadBudget,
  normalizeQuality,
  uploadMode,
  type CallQuality,
  type UploadConditions,
  type UploadMode,
} from "../../src/web/lib/upload-policy.js";

const QUALITIES: CallQuality[] = ["excellent", "good", "poor", "lost", "unknown"];

describe("uploadMode", () => {
  it("over all 40 combinations: 30 full (no take or no call), 7 paused, 3 trickle", () => {
    const count: Record<UploadMode, number> = { full: 0, trickle: 0, paused: 0 };
    for (const takeRunning of [false, true]) {
      for (const callConnected of [false, true]) {
        for (const quality of QUALITIES) {
          for (const saveData of [false, true]) count[uploadMode({ takeRunning, callConnected, quality, saveData })] += 1;
        }
      }
    }
    expect(count).toEqual({ full: 30, paused: 7, trickle: 3 });
  });

  it("spells out the decisions the room depends on", () => {
    const base: UploadConditions = { takeRunning: true, callConnected: true, quality: "good", saveData: false };
    expect(uploadMode(base)).toBe("trickle");
    expect(uploadMode({ ...base, quality: "excellent" })).toBe("trickle");
    expect(uploadMode({ ...base, quality: "unknown" })).toBe("trickle");
    expect(uploadMode({ ...base, quality: "poor" })).toBe("paused");
    expect(uploadMode({ ...base, quality: "lost" })).toBe("paused");
    expect(uploadMode({ ...base, saveData: true })).toBe("paused");
  });

  it("not in a call or not recording is full whatever the quality or saveData says", () => {
    for (const quality of QUALITIES) {
      expect(uploadMode({ takeRunning: true, callConnected: false, quality, saveData: true })).toBe("full");
      expect(uploadMode({ takeRunning: false, callConnected: true, quality, saveData: true })).toBe("full");
      expect(uploadMode({ takeRunning: false, callConnected: false, quality, saveData: false })).toBe("full");
    }
  });

  it("recovers: poor -> good flips paused to trickle; the end of the take flips to full", () => {
    const during: UploadConditions = { takeRunning: true, callConnected: true, quality: "poor", saveData: false };
    expect(uploadMode(during)).toBe("paused");
    expect(uploadMode({ ...during, quality: "good" })).toBe("trickle");
    expect(uploadMode({ ...during, quality: "good", takeRunning: false })).toBe("full");
    expect(uploadMode({ ...during, takeRunning: false })).toBe("full"); // even while the call is still poor
  });

  it("a tight browser storage uploads at full speed even during a take on a poor call: only the upload frees room", () => {
    for (const quality of QUALITIES) {
      for (const saveData of [false, true]) expect(uploadMode({ takeRunning: true, callConnected: true, quality, saveData, storageTight: true })).toBe("full");
    }
    expect(uploadMode({ takeRunning: true, callConnected: true, quality: "poor", saveData: false, storageTight: false })).toBe("paused");
  });
});

describe("UploadBudget", () => {
  const free = { bandwidthLimited: false, rttMs: 40 };

  it("grows step by step while the uplink is free, never past the ceiling", () => {
    const budget = new UploadBudget();
    expect(budget.bytesPerSecond).toBe(TRICKLE_START);
    expect(budget.update(free)).toBe(true);
    expect(budget.bytesPerSecond).toBe(TRICKLE_START + TRICKLE_STEP);
    for (let i = 0; i < 100; i += 1) budget.update(free);
    expect(budget.bytesPerSecond).toBe(TRICKLE_MAX);
    expect(budget.update(free)).toBe(false); // at the ceiling nothing changes, so the uploader is not woken for nothing
  });

  it("halves when the call's video is held back by the bandwidth estimate, down to the floor and no lower", () => {
    const budget = new UploadBudget();
    budget.update({ ...free, bandwidthLimited: true });
    expect(budget.bytesPerSecond).toBe(TRICKLE_START / 2);
    for (let i = 0; i < 20; i += 1) budget.update({ ...free, bandwidthLimited: true });
    expect(budget.bytesPerSecond).toBe(TRICKLE_MIN);
  });

  it("halves when the round trip rises more than RTT_RISE_MS above the lowest recent one (queueing on the uplink), not before", () => {
    const budget = new UploadBudget();
    budget.update({ bandwidthLimited: false, rttMs: 40 });
    const grown = budget.bytesPerSecond;
    budget.update({ bandwidthLimited: false, rttMs: 40 + RTT_RISE_MS }); // at the threshold: still free
    expect(budget.bytesPerSecond).toBe(grown + TRICKLE_STEP);
    budget.update({ bandwidthLimited: false, rttMs: 41 + RTT_RISE_MS });
    expect(budget.bytesPerSecond).toBe(Math.floor((grown + TRICKLE_STEP) / 2));
  });

  it("forgets a low round trip after RTT_WINDOW samples: a route that is slower for good is the new normal, not congestion", () => {
    const budget = new UploadBudget();
    budget.update({ bandwidthLimited: false, rttMs: 20 });
    for (let i = 0; i < RTT_WINDOW; i += 1) budget.update({ bandwidthLimited: false, rttMs: 300 });
    const before = budget.bytesPerSecond;
    budget.update({ bandwidthLimited: false, rttMs: 300 });
    expect(budget.bytesPerSecond).toBe(Math.min(TRICKLE_MAX, before + TRICKLE_STEP));
  });

  it("a sample without a round trip still counts the bandwidth limit", () => {
    const budget = new UploadBudget();
    budget.update({ bandwidthLimited: false, rttMs: null });
    expect(budget.bytesPerSecond).toBe(TRICKLE_START + TRICKLE_STEP);
    budget.update({ bandwidthLimited: true, rttMs: null });
    expect(budget.bytesPerSecond).toBe(Math.floor((TRICKLE_START + TRICKLE_STEP) / 2));
  });
});

describe("normalizeQuality", () => {
  it("maps the LiveKit ConnectionQuality strings", () => {
    for (const quality of ["excellent", "good", "poor", "lost", "unknown"] as const) expect(normalizeQuality(quality)).toBe(quality);
  });

  it("maps anything else to unknown", () => {
    for (const value of [undefined, "", "Excellent", "GOOD", "bad", "0", " poor"]) expect(normalizeQuality(value)).toBe("unknown");
  });
});

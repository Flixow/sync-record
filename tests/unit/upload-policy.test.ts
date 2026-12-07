import { describe, expect, it } from "vitest";
import {
  TRICKLE_BYTES_PER_SECOND,
  normalizeQuality,
  trickleDelayMs,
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

describe("trickleDelayMs", () => {
  const BATCH = 4 * 1024 * 1024;

  it("waits the rest of bytes / rate after the time the batch itself took", () => {
    const total = Math.ceil((BATCH / TRICKLE_BYTES_PER_SECOND) * 1000); // 4 MiB at 96 KiB/s = 42 667 ms
    expect(total).toBe(42_667);
    expect(trickleDelayMs(BATCH, 0)).toBe(total);
    expect(trickleDelayMs(BATCH, 2000)).toBe(total - 2000);
    expect(trickleDelayMs(BATCH, total)).toBe(0);
    expect(trickleDelayMs(BATCH, total + 5000)).toBe(0);
  });

  it("never lets the average of (batch time + wait) exceed the rate, for any size and duration", () => {
    for (const bytes of [1, 1000, 96 * 1024, 300_000, BATCH]) {
      for (const elapsed of [0, 1, 250, 999.5, 10_000, 100_000]) {
        const wait = trickleDelayMs(bytes, elapsed);
        expect(wait).toBeGreaterThanOrEqual(0);
        const seconds = (elapsed + wait) / 1000;
        expect(bytes / seconds).toBeLessThanOrEqual(TRICKLE_BYTES_PER_SECOND * (1 + 1e-9));
      }
    }
  });

  it("handles degenerate input without a negative or NaN wait", () => {
    expect(trickleDelayMs(0, 100)).toBe(0);
    expect(trickleDelayMs(-5, 100)).toBe(0);
    expect(trickleDelayMs(Number.NaN, 100)).toBe(0);
    expect(trickleDelayMs(BATCH, -1000)).toBe(trickleDelayMs(BATCH, 0)); // a clock that went backwards is not a bonus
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

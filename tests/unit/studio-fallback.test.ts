import { describe, expect, it } from "vitest";
import { THRESHOLDS, initialFallback, onFault, onRetry, onSample, studioInCall, studioRecordingFps, toReport, type FallbackState, type LoadSample } from "../../src/web/lib/studio-fallback.js";

// The order in which the studio gives up (ADR 0001, D17): the studio recording lowers its frame rate, then stops, then the studio in the
// call goes off. The plain camera recording is not a level here at all.

const CALM: Omit<LoadSample, "atMs"> = { workerBusy: 0.2, dropped: 0, mainBusy: 0.05 };
const HOT: Omit<LoadSample, "atMs"> = { workerBusy: 1.2, dropped: 0.5, mainBusy: 0.1 };

/** Feeds one sample a second of the same kind from `fromMs` for `seconds`. */
function run(state: FallbackState, kind: Omit<LoadSample, "atMs">, fromMs: number, seconds: number): FallbackState {
  let next = state;
  for (let second = 0; second <= seconds; second++) next = onSample(next, { ...kind, atMs: fromMs + second * 1000 });
  return next;
}

describe("studio fallback", () => {
  it("stays at full while the computer copes", () => {
    const state = run(initialFallback(0), CALM, 0, 120);
    expect(state.level).toBe("full");
    expect(toReport(state)).toBeNull();
  });

  it("does not react to a short spike", () => {
    let state = run(initialFallback(0), CALM, 0, 10);
    state = run(state, HOT, 11_000, 2);
    state = run(state, CALM, 14_000, 10);
    expect(state.level).toBe("full");
  });

  it("gives up one step at a time, recording rate first, then the recording, then the call, never skipping a step", () => {
    let state = run(initialFallback(0), HOT, 0, THRESHOLDS.overloadMs / 1000 + 1);
    expect(state.level).toBe("recording-reduced");
    expect(studioRecordingFps(state.level)).toBeLessThan(studioRecordingFps("full"));
    expect(studioRecordingFps(state.level)).toBeGreaterThan(0);
    expect(studioInCall(state.level)).toBe(true);

    state = run(state, HOT, 6000, 4); // overloaded since 6 s, four seconds: the next step
    expect(state.level).toBe("recording-off");
    expect(studioRecordingFps(state.level)).toBe(0);
    expect(studioInCall(state.level)).toBe(true);

    state = run(state, HOT, 11_000, 4);
    expect(state.level).toBe("call-off");
    expect(studioInCall(state.level)).toBe(false);
    expect(toReport(state)).toEqual({ level: "call-off", reason: "overload" });
  });

  it("waits for the effect of a step before the next one", () => {
    let state = run(initialFallback(0), HOT, 0, 5);
    expect(state.level).toBe("recording-reduced"); // the step came at 5 s
    state = run(state, HOT, 6000, 3);
    expect(state.level).toBe("recording-reduced"); // overloaded for 3 s since the step: not yet
    state = onSample(state, { ...HOT, atMs: 10_000 });
    expect(state.level).toBe("recording-off");
  });

  it("comes back one step after a long calm, and from `call-off` only by a retry", () => {
    let state = run(initialFallback(0), HOT, 0, 5);
    expect(state.level).toBe("recording-reduced");
    state = run(state, CALM, 10_000, THRESHOLDS.calmMs / 1000 + 1);
    expect(state.level).toBe("full");
    expect(toReport(state)).toBeNull();

    const off = onFault(initialFallback(0), "model", 100);
    expect(run(off, CALM, 200, 300).level).toBe("call-off");
    expect(onRetry(1000).level).toBe("full");
  });

  it("a fault of the pipeline switches everything of the studio off at once, with its reason", () => {
    const state = onFault(initialFallback(0), "graphics", 50);
    expect(toReport(state)).toEqual({ level: "call-off", reason: "graphics" });
  });
});

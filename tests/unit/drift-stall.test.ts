import { describe, expect, it } from "vitest";
import { estimateDrift, recordedEndMs } from "../../src/shared/drift.js";

// A real track: the device stopped delivering 12.6 s before the browser fired `ended`. The file holds the audio up to the stall; the event time is the wall end.
describe("the end of a recording that stalled before it ended", () => {
  const START = 1_000_000;

  it("is the last chunk when it is well before the stop, and the stop when the track delivered until it", () => {
    expect(recordedEndMs(START + 309_730, START + 297_190)).toBe(START + 297_190);
    expect(recordedEndMs(START + 309_730, START + 309_000)).toBe(START + 309_730); // the last chunk of a healthy track is up to a timeslice before the stop
    expect(recordedEndMs(START + 309_730, undefined)).toBe(START + 309_730); // an older client says nothing
    expect(recordedEndMs(null, START + 100)).toBeNull();
  });

  it("does not stretch the rate: a long take with a short stall would otherwise be corrected for a drift that is not there", () => {
    // 3 h of audio that stalled 12.6 s before the event: 12.6 s of 10 800 s is 1167 ppm, a "drift" just above the usual guard
    const wallMs = 3 * 3600 * 1000;
    const mediaSec = (wallMs - 12_600) / 1000;
    const stretched = estimateDrift({ startClientMs: START, endClientMs: START + wallMs, mediaDurationSec: mediaSec, samples: [] });
    const fromLastSample = estimateDrift({ startClientMs: START, endClientMs: recordedEndMs(START + wallMs, START + wallMs - 12_600), mediaDurationSec: mediaSec, samples: [] });
    expect(Math.abs(stretched.ppm)).toBeGreaterThan(1000);
    expect(Math.abs(fromLastSample.ppm)).toBeLessThan(1);
  });
});

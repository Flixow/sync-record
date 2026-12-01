import { describe, expect, it } from "vitest";
import { cameraOffsetMs } from "../../src/web/lib/studio-anchor.js";
import { CaptureClock } from "../../src/web/lib/studio-capture-clock.js";

// A camera at `fps` on its own clock whose frames reach the worker `delayMs` after they were captured; frame i is captured at 1_000_000 + i * interval (client clock).
function camera(fps: number, delayMs = 3) {
  const interval = 1000 / fps;
  const captureMs = (i: number): number => 1_000_000 + i * interval;
  const timestampUs = (i: number): number => 5_000_000_000 + i * interval * 1000; // the camera's own clock
  return { interval, captureMs, timestampUs, delayMs };
}

function seen(cam: ReturnType<typeof camera>, from: number, to: number, wait: (i: number) => number = () => 0): CaptureClock {
  const clock = new CaptureClock();
  for (let i = from; i <= to; i += 1) clock.observe(cam.timestampUs(i), cam.captureMs(i) + cam.delayMs + wait(i));
  return clock;
}

describe("cameraOffsetMs", () => {
  it("is the camera-clock distance of the two first frames, whatever the pipeline delay and the start events were", () => {
    for (const fps of [10, 20, 30]) {
      const cam = camera(fps);
      const n = Math.round((40_000 * fps) / 1000); // the studio recorder's first frame was captured 40 s into the camera file
      const offset = cameraOffsetMs({ timestampUs: cam.timestampUs(n), cameraFirstTimestampUs: cam.timestampUs(0), cameraCallTimestampUs: cam.timestampUs(0) - 10_000, intervalMs: cam.interval });
      expect(offset).toBeCloseTo((n * 1000) / fps, 6);
    }
  });

  it("takes the camera's first frame to be half an interval after its call when the worker could not tell, which is right to within half an interval", () => {
    for (const fps of [10, 20]) {
      const interval = 1000 / fps;
      const callUs = 7_000_000;
      for (const wait of [0.05, 0.5, 0.95]) {
        const trueFirstUs = callUs + wait * interval * 1000; // the first frame came `wait` of an interval after the call
        const studioUs = callUs + 9_000_000;
        const told = cameraOffsetMs({ timestampUs: studioUs, cameraFirstTimestampUs: trueFirstUs, cameraCallTimestampUs: callUs, intervalMs: interval })!;
        const guessed = cameraOffsetMs({ timestampUs: studioUs, cameraFirstTimestampUs: null, cameraCallTimestampUs: callUs, intervalMs: interval })!;
        expect(Math.abs(guessed - told)).toBeLessThanOrEqual(interval / 2 + 1e-9);
      }
    }
  });

  it("declares nothing when there is no camera recording to be placed against (a person without a camera, a worker that saw no frame)", () => {
    expect(cameraOffsetMs({ timestampUs: 5, cameraFirstTimestampUs: null, cameraCallTimestampUs: null, intervalMs: 50 })).toBeNull();
  });
});

describe("CaptureClock", () => {
  it("knows nothing before the first frame", () => {
    const clock = new CaptureClock();
    expect(clock.captureMs(1000)).toBeNull();
    expect(clock.timestampAt(1000)).toBeNull();
    expect(clock.firstFrameAtOrAfter(1000)).toBeNull();
  });

  it("finds the first frame a recorder called at an instant was given, at 10 and at 20 frames a second", () => {
    for (const fps of [10, 20]) {
      const cam = camera(fps);
      const clock = seen(cam, 0, 30);
      const call = cam.captureMs(12) - 0.5 * cam.interval; // between the captures of frames 11 and 12
      expect(clock.firstFrameAtOrAfter(call)).toBe(cam.timestampUs(12));
    }
  });

  it("goes by when a frame was captured, not when the worker read it: a frame that waited in the queue is still the one before the call", () => {
    const cam = camera(20);
    // frame 11 was captured 4 ms before the call but the busy worker read it 30 ms later, after the call; frame 12 was read on time
    const call = cam.captureMs(11) + 4;
    const clock = seen(cam, 0, 30, (i) => (i === 11 ? 30 : 0));
    expect(clock.firstFrameAtOrAfter(call)).toBe(cam.timestampUs(12));
  });

  it("puts the first frame on the camera's frame grid when the worker lost the frames around the call (a busy worker lets the camera's queue drop some)", () => {
    const cam = camera(20);
    const clock = new CaptureClock();
    for (let i = 0; i < 10; i += 1) clock.observe(cam.timestampUs(i), cam.captureMs(i) + cam.delayMs);
    clock.observe(cam.timestampUs(14), cam.captureMs(14) + cam.delayMs); // frames 10 to 13 never reached the worker
    expect(clock.firstFrameAtOrAfter(cam.captureMs(11) - 20)).toBe(cam.timestampUs(11)); // the frame before was 9; the next one on the grid after the call is 11
    expect(clock.firstFrameAtOrAfter(cam.captureMs(12) + 5)).toBe(cam.timestampUs(13));
    expect(clock.intervalMs()).toBeCloseTo(50, 6);
  });

  it("says nothing when there is no frame from before the call to count from", () => {
    const cam = camera(20);
    const clock = seen(cam, 5, 30);
    expect(clock.firstFrameAtOrAfter(cam.captureMs(2))).toBeNull(); // nothing logged before the call
    expect(clock.firstFrameAtOrAfter(cam.captureMs(30) + 5000)).toBeNull(); // the last frame before it is seconds older: the worker was not reading
  });

  it("knows when the frames it has reach far enough past an instant to tell", () => {
    const cam = camera(20);
    const clock = seen(cam, 0, 10);
    expect(clock.reaches(cam.captureMs(10) - 100)).toBe(true);
    expect(clock.reaches(cam.captureMs(10) - 50)).toBe(false); // the call was one frame ago: the frame after it may not have come yet
  });

  it("reads the camera clock at a client instant, and follows a slow drift between the two clocks", () => {
    const clock = new CaptureClock();
    // the camera clock runs 50 ppm fast against the client clock: 100 s later the two differ by 5 ms
    for (let i = 0; i < 2000; i += 1) {
      const trueMs = i * 50;
      clock.observe(trueMs * 1000 * (1 + 50e-6), 1000 + trueMs + 3);
    }
    const last = 1999 * 50;
    expect(Math.abs(clock.timestampAt(1000 + last)! / 1000 - last * (1 + 50e-6))).toBeLessThan(4);
    clock.reset();
    expect(clock.timestampAt(1000)).toBeNull();
  });
});

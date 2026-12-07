import { describe, expect, it } from "vitest";
import { LEVEL_THRESHOLDS, LevelPolicy, type LevelState } from "../../src/web/lib/level-policy.js";

interface Change {
  atMs: number;
  state: LevelState;
}

/** Pushes `peaks.length` seconds (10 samples each) starting at second `from`; returns every reported change. */
function feed(policy: LevelPolicy, from: number, peaks: number[], mic: boolean | boolean[] = true): Change[] {
  const changes: Change[] = [];
  let state = policy.state;
  peaks.forEach((peakDb, index) => {
    for (let i = 0; i < 10; i += 1) {
      const atMs = (from + index) * 1000 + i * 100;
      const micActive = Array.isArray(mic) ? (mic[index] ?? true) : mic;
      const next = policy.push({ atMs, peakDb, micActive });
      if (next !== state) {
        changes.push({ atMs, state: next });
        state = next;
      }
    }
  });
  return changes;
}

/** A sample at the start of `second` that closes the previous second; its own -Infinity peak adds no loudness evidence. */
const close = (policy: LevelPolicy, second: number, mic = true): LevelState =>
  policy.push({ atMs: second * 1000, peakDb: Number.NEGATIVE_INFINITY, micActive: mic });

const repeat = (peak: number, seconds: number): number[] => Array.from({ length: seconds }, () => peak);

interface Reading {
  /** Raw peak of the second. */
  peak: number;
  /** Peak of the call's echo-cancelled capture of the second; absent = no such capture. */
  speech?: number;
  /** The reader saw all the audio of the second (default true). */
  covered?: boolean;
}

/** Like `feed`, with the echo-cancelled capture and the coverage of each second. */
function feedReadings(policy: LevelPolicy, from: number, seconds: Reading[]): Change[] {
  const changes: Change[] = [];
  let state = policy.state;
  seconds.forEach(({ peak, speech, covered }, index) => {
    for (let i = 0; i < 10; i += 1) {
      const atMs = (from + index) * 1000 + i * 100;
      const next = policy.push({ atMs, peakDb: peak, micActive: true, ...(speech === undefined ? {} : { speechDb: speech }), ...(covered === undefined ? {} : { covered }) });
      if (next !== state) {
        changes.push({ atMs, state: next });
        state = next;
      }
    }
  });
  return changes;
}

describe("level policy: silent", () => {
  it("needs 6 full seconds below -60 dBFS with the mic active", () => {
    const five = new LevelPolicy();
    feed(five, 0, repeat(-61, 5));
    expect(close(five, 5)).toBe("ok");

    const six = new LevelPolicy();
    feed(six, 0, repeat(-61, 6));
    expect(close(six, 6)).toBe("silent");
  });

  it("is not silent exactly at -60 dBFS, and -Infinity or NaN count as silence", () => {
    const edge = new LevelPolicy();
    feed(edge, 0, repeat(-60, 8));
    expect(edge.state).toBe("ok");

    const dead = new LevelPolicy();
    feed(dead, 0, repeat(Number.NEGATIVE_INFINITY, 6));
    expect(close(dead, 6)).toBe("silent");

    const nan = new LevelPolicy();
    feed(nan, 0, repeat(Number.NaN, 6));
    expect(close(nan, 6)).toBe("silent");
  });

  it("one second above the threshold inside the window prevents it", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, [-61, -61, -59, -61, -61, -61, -61]);
    expect(close(policy, 7)).toBe("ok");
  });

  it("a muted mic is never silent, not even a single muted sample in a second", () => {
    const muted = new LevelPolicy();
    feed(muted, 0, repeat(-90, 30), false);
    expect(muted.state).toBe("ok");

    const oneMutedSecond = new LevelPolicy();
    feed(oneMutedSecond, 0, repeat(-90, 8), [true, true, false, true, true, true, true, true]);
    expect(oneMutedSecond.state).toBe("ok");

    const oneMutedSample = new LevelPolicy();
    for (let ms = 0; ms < 8000; ms += 100) oneMutedSample.push({ atMs: ms, peakDb: -90, micActive: ms !== 2500 });
    expect(oneMutedSample.state).toBe("ok");
  });

  it("seconds without samples are unobserved, never counted as silence", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 3)); // seconds 0..2
    const changes = feed(policy, 4, repeat(-90, 6)); // second 3 has no samples; seconds 4..9
    expect(changes).toEqual([]);
    expect(close(policy, 10)).toBe("silent");
  });
});

describe("level policy: quiet", () => {
  it("speech whose raw peaks stay under -46 dBFS for 8 s is quiet; 7 s is not enough", () => {
    const seven = new LevelPolicy();
    feed(seven, 0, repeat(-48, 7));
    expect(close(seven, 7)).toBe("ok");

    const eight = new LevelPolicy();
    feed(eight, 0, repeat(-48, 8));
    expect(close(eight, 8)).toBe("quiet");
  });

  it("a built-in laptop mic at a normal distance is not quiet: raw peaks of -46 dBFS and louder are ok", () => {
    // -40 and -36 were "quiet" before (the ADR had -32); the raw mic has no auto gain, the call lifts such a voice by about 30 dB
    const table: [number, LevelState][] = [
      [-58, "ok"], // noise floor, not speech
      [-50, "ok"], // still the noise floor without the call's capture
      [-49, "quiet"],
      [-47, "quiet"],
      [-46, "ok"],
      [-40, "ok"],
      [-36, "ok"],
      [-20, "ok"],
    ];
    for (const [peak, expected] of table) {
      const policy = new LevelPolicy();
      feed(policy, 0, repeat(peak, 8));
      expect([peak, close(policy, 8)]).toEqual([peak, expected]);
    }
  });

  it("the noise floor is ok: without the call's capture a second is speech only above -50 dBFS", () => {
    for (const floor of [-58, -50]) {
      const policy = new LevelPolicy();
      feed(policy, 0, repeat(floor, 20));
      expect(policy.state).toBe("ok");
    }
  });

  it("needs at least 3 speech seconds in the 8 s window", () => {
    const two = new LevelPolicy();
    feed(two, 0, [-58, -48, -58, -58, -48, -58, -58, -58]);
    expect(close(two, 8)).toBe("ok");

    const three = new LevelPolicy();
    feed(three, 0, [-58, -48, -58, -58, -48, -58, -48, -58]);
    expect(close(three, 8)).toBe("quiet");
  });

  it("one normal-volume second in the 8 s window prevents it", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, [-48, -48, -48, -40, -48, -48, -48, -48]);
    expect(close(policy, 8)).toBe("ok");
  });

  it("works while the call mic is muted (the recorded mic is what matters)", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-48, 8), false);
    expect(close(policy, 8, false)).toBe("quiet");
  });
});

describe("level policy: quiet with the call's echo-cancelled capture (no headphones)", () => {
  it("the others' voices coming out of the speakers are not the person speaking quietly", () => {
    // The person listens: the raw mic hears the other side at -48 dBFS, the echo-cancelled capture has removed it.
    const listening = new LevelPolicy();
    feedReadings(listening, 0, Array.from({ length: 30 }, () => ({ peak: -48, speech: -60 })));
    expect(listening.state).toBe("ok");

    // The same raw level without that capture counts as speech, which is why the capture is read when it exists.
    const rawOnly = new LevelPolicy();
    feed(rawOnly, 0, repeat(-48, 8));
    expect(close(rawOnly, 8)).toBe("quiet");
  });

  it("a quiet own voice is quiet, also under the raw noise floor rule", () => {
    for (const peak of [-58, -50]) {
      const policy = new LevelPolicy();
      feedReadings(policy, 0, Array.from({ length: 8 }, () => ({ peak, speech: -25 })));
      expect([peak, close(policy, 8)]).toEqual([peak, "quiet"]);
    }
  });

  it("only the seconds the person speaks are judged: a louder other side in the pauses does not hide a quiet voice", () => {
    const policy = new LevelPolicy();
    const seconds: Reading[] = [-50, -30, -50, -30, -50, -30, -50, -50].map((peak) => (peak === -30 ? { peak, speech: -55 } : { peak, speech: -20 }));
    feedReadings(policy, 0, seconds);
    expect(close(policy, 8)).toBe("quiet");
  });

  it("a voice of normal raw level is ok whatever the capture reads", () => {
    const policy = new LevelPolicy();
    feedReadings(policy, 0, Array.from({ length: 20 }, () => ({ peak: -36, speech: -5 })));
    expect(policy.state).toBe("ok");
  });
});

describe("level policy: readings that missed audio", () => {
  it("seconds a throttled reader saw only in part never make it quiet", () => {
    const policy = new LevelPolicy();
    feedReadings(policy, 0, Array.from({ length: 30 }, () => ({ peak: -48, covered: false })));
    expect(policy.state).toBe("ok");
    feedReadings(policy, 30, Array.from({ length: 8 }, () => ({ peak: -48 })));
    expect(close(policy, 38)).toBe("quiet");
  });

  it("a few late readings do not hold a real warning back; a mostly unobserved window does", () => {
    const twoLate = new LevelPolicy();
    feedReadings(twoLate, 0, Array.from({ length: 8 }, (_, index) => ({ peak: -48, covered: index !== 3 && index !== 5 })));
    expect(close(twoLate, 8)).toBe("quiet");

    const threeLate = new LevelPolicy();
    feedReadings(threeLate, 0, Array.from({ length: 8 }, (_, index) => ({ peak: -48, covered: index % 2 === 0 || index === 7 })));
    expect(close(threeLate, 8)).toBe("ok");
  });

  it("a warning that only partly seen seconds follow lapses after a minute instead of staying stale", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-48, 8));
    expect(close(policy, 8)).toBe("quiet");
    // The tab gets throttled while the person keeps talking (maybe louder): nothing is known about the level any more.
    const changes = feedReadings(policy, 8, Array.from({ length: 62 }, () => ({ peak: -48, covered: false })));
    expect(changes).toEqual([{ atMs: 68000, state: "ok" }]);
  });

  it("silent does not depend on coverage: digital silence is silence however much of it was read", () => {
    const policy = new LevelPolicy();
    feedReadings(policy, 0, Array.from({ length: 7 }, () => ({ peak: Number.NEGATIVE_INFINITY, covered: false })));
    expect(policy.state).toBe("silent");
  });
});

describe("level policy: clipping", () => {
  it("needs 3 seconds above -1 dBFS in the last 10; 2 are not enough", () => {
    const two = new LevelPolicy();
    feed(two, 0, [0, -30, 0, -30, -30, -30, -30, -30, -30, -30, -30, -30]);
    expect(two.state).toBe("ok");

    const three = new LevelPolicy();
    feed(three, 0, [0, -30, 0, -30, 0]);
    expect(close(three, 5)).toBe("clipping");
  });

  it("-1 dBFS exactly does not count", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-1, 12));
    expect(policy.state).toBe("ok");
    const above = new LevelPolicy();
    feed(above, 0, repeat(-0.9, 3));
    expect(close(above, 3)).toBe("clipping");
  });

  it("three clipping seconds spread over more than 10 s do not add up", () => {
    const policy = new LevelPolicy();
    const peaks = repeat(-30, 22);
    for (const second of [0, 5, 10]) peaks[second] = 0;
    // seconds 0 and 10 are 11 s apart: never three inside one 10 s window
    feed(policy, 0, peaks);
    expect(policy.state).toBe("ok");
  });

  it("three clipping seconds exactly 10 s wide still count (window is the last 10 seconds)", () => {
    const policy = new LevelPolicy();
    const peaks = repeat(-30, 10);
    for (const second of [0, 4, 9]) peaks[second] = 0;
    feed(policy, 0, peaks);
    expect(close(policy, 10)).toBe("clipping");
  });
});

describe("level policy: priority and recovery", () => {
  it("clipping wins over silent while both hold, then silent takes over once clipping has aged out", () => {
    const policy = new LevelPolicy();
    const changes = feed(policy, 0, [0, 0, 0, ...repeat(-90, 12)]);
    expect(changes).toEqual([
      { atMs: 3000, state: "clipping" },
      { atMs: 12000, state: "silent" },
    ]);
  });

  it("silent recovers when speech returns: 2 of the last 3 seconds above -55 dBFS", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 7));
    expect(policy.state).toBe("silent");
    const changes = feed(policy, 7, [-30, -90, -30, -90, -90]);
    // second 7 loud, 8 silent, 9 loud: 2 of 3 once second 9 is closed (at 10000), hold time long over
    expect(changes).toEqual([{ atMs: 10000, state: "ok" }]);
  });

  it("a single cough does not clear silent", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 7));
    feed(policy, 7, [-20, ...repeat(-90, 12)]);
    expect(policy.state).toBe("silent");
  });

  it("silent ends at once (after the hold) when the mic is muted", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 7));
    const changes = feed(policy, 7, repeat(-90, 6), false);
    expect(changes).toEqual([{ atMs: 10000, state: "ok" }]);
  });

  it("quiet recovers when a speech second reaches -42 dBFS, not before", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-48, 8));
    expect(close(policy, 8)).toBe("quiet");
    feed(policy, 8, repeat(-43, 4)); // louder, but below -42: still quiet
    expect(policy.state).toBe("quiet");
    const changes = feed(policy, 12, repeat(-41, 2));
    expect(changes).toEqual([{ atMs: 13000, state: "ok" }]);
  });

  it("a pause does not end quiet (no new warning at every turn); a minute without speech does", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-48, 8));
    expect(close(policy, 8)).toBe("quiet");
    feed(policy, 8, repeat(-58, 59)); // noise floor, above -60 so not silent either; the last speech second was 7
    expect(policy.state).toBe("quiet");
    const changes = feed(policy, 67, repeat(-58, 3));
    expect(changes).toEqual([{ atMs: 68000, state: "ok" }]);
  });

  it("with the call's capture, quiet holds while the person listens to the other side and ends at a normal voice", () => {
    const policy = new LevelPolicy();
    feedReadings(policy, 0, Array.from({ length: 8 }, () => ({ peak: -50, speech: -20 })));
    expect(close(policy, 8)).toBe("quiet");
    feedReadings(policy, 8, Array.from({ length: 30 }, () => ({ peak: -50, speech: -60 })));
    expect(policy.state).toBe("quiet");
    const changes = feedReadings(policy, 38, Array.from({ length: 2 }, () => ({ peak: -36, speech: -5 })));
    expect(changes).toEqual([{ atMs: 39000, state: "ok" }]);
  });

  it("clipping recovers only when at most 1 of the last 10 seconds is above -1 dBFS", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, [0, 0, 0, ...repeat(-30, 7)]);
    expect(policy.state).toBe("clipping");
    // seconds 0..2 clip. Window at second s covers s-10..s-1: count 2 at s=11, 1 at s=12.
    const changes = feed(policy, 10, repeat(-30, 4));
    expect(changes).toEqual([{ atMs: 12000, state: "ok" }]);
  });
});

describe("level policy: hysteresis keeps a warning from flapping", () => {
  it("clipping hovering at 2 of 10 seconds stays clipping (one transition)", () => {
    const policy = new LevelPolicy();
    const peaks = repeat(-30, 60);
    for (const second of [0, 1, 2]) peaks[second] = 0;
    for (let second = 5; second < 60; second += 5) peaks[second] = 0; // two per ten seconds afterwards
    const changes = feed(policy, 0, peaks);
    expect(changes).toEqual([{ atMs: 3000, state: "clipping" }]);
  });

  it("silent hovering just above the entry threshold stays silent (one transition)", () => {
    const policy = new LevelPolicy();
    const peaks = [...repeat(-90, 7), ...Array.from({ length: 60 }, (_, index) => (index % 2 === 0 ? -59 : -90))];
    const changes = feed(policy, 0, peaks);
    expect(changes).toEqual([{ atMs: 6000, state: "silent" }]);
  });

  it("quiet hovering between -46 and -42 dBFS stays quiet (one transition)", () => {
    const policy = new LevelPolicy();
    const peaks = [...repeat(-48, 8), ...Array.from({ length: 60 }, (_, index) => (index % 2 === 0 ? -45 : -48))];
    const changes = feed(policy, 0, peaks);
    expect(changes).toEqual([{ atMs: 8000, state: "quiet" }]);
  });

  it("holds every reported state for at least minHoldMs, whatever the signal does", () => {
    // deterministic pseudo-random walk over all four regimes, one level per second
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const levels = [Number.NEGATIVE_INFINITY, -80, -55, -40, -35, -20, -3, 0];
    const peaks: number[] = [];
    while (peaks.length < 1800) {
      const level = levels[Math.floor(next() * levels.length)] as number;
      const run = 1 + Math.floor(next() * 12);
      for (let i = 0; i < run; i += 1) peaks.push(level);
    }
    const policy = new LevelPolicy();
    const changes = feed(policy, 0, peaks, peaks.map((_, index) => index % 50 >= 4));
    expect(changes.length).toBeGreaterThan(4);
    for (let i = 1; i < changes.length; i += 1) {
      expect((changes[i] as Change).atMs - (changes[i - 1] as Change).atMs).toBeGreaterThanOrEqual(LEVEL_THRESHOLDS.minHoldMs);
    }
  });

  it("a state that the signal already left is only dropped after minHoldMs", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 7)); // silent from 6000
    // mute from second 7: the muted second 7 is closed at 8000, but the state was only reached at 6000
    const log = feed(policy, 7, repeat(-90, 5), false);
    expect(log).toEqual([{ atMs: 10000, state: "ok" }]);
  });
});

describe("level policy: gaps and reset", () => {
  it("a pause of more than 3 s resets the window: 3 s + pause + 3 s of silence is not 6 s of silence", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 3));
    feed(policy, 8, repeat(-90, 3)); // gap 5.1 s since the last sample
    expect(close(policy, 11)).toBe("ok");
    feed(policy, 11, repeat(-90, 4));
    expect(close(policy, 15)).toBe("silent"); // 6 genuine seconds (8..13) after the gap
  });

  it("a pause of exactly 3 s is not a gap", () => {
    const policy = new LevelPolicy();
    policy.push({ atMs: 0, peakDb: -90, micActive: true });
    policy.push({ atMs: 900, peakDb: -90, micActive: true });
    policy.push({ atMs: 3900, peakDb: -90, micActive: true }); // 3000 ms later: window kept
    for (let ms = 4000; ms < 9000; ms += 100) policy.push({ atMs: ms, peakDb: -90, micActive: true });
    // seconds 0 and 3..8 present: 3..8 is six full seconds
    expect(policy.push({ atMs: 9000, peakDb: -90, micActive: true })).toBe("silent");
  });

  it("a reported warning does not survive a gap: state goes back to ok", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 7));
    expect(policy.state).toBe("silent");
    expect(policy.push({ atMs: 7000 + 3500, peakDb: -90, micActive: true })).toBe("ok");
  });

  it("a gap also clears the hold time: a warning can be reported again right after a fresh window", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, [0, 0, 0, 0]);
    expect(policy.state).toBe("clipping");
    const changes = feed(policy, 20, [0, 0, 0, 0]);
    expect(changes).toEqual([
      { atMs: 20000, state: "ok" },
      { atMs: 23000, state: "clipping" },
    ]);
  });

  it("time running backwards resets instead of corrupting the window", () => {
    const policy = new LevelPolicy();
    feed(policy, 100, repeat(-90, 7));
    expect(policy.state).toBe("silent");
    expect(policy.push({ atMs: 5000, peakDb: -90, micActive: true })).toBe("ok");
  });

  it("reset() forgets everything", () => {
    const policy = new LevelPolicy();
    feed(policy, 0, repeat(-90, 7));
    policy.reset();
    expect(policy.state).toBe("ok");
    feed(policy, 8, repeat(-90, 4));
    expect(close(policy, 12)).toBe("ok");
  });
});

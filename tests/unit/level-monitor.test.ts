import { describe, expect, it } from "vitest";
import { LevelMonitor, type PeakSource } from "../../src/web/lib/level-monitor.js";
import { LevelPolicy, type LevelState } from "../../src/web/lib/level-policy.js";

interface FakeSource extends PeakSource {
  starts: number;
  stops: number;
  /** Delivers one reading as the audio graph would, also after stop (a late callback). */
  emit(peakDb: number): void;
}

function fakeSource(): FakeSource {
  let callback: ((peakDb: number) => void) | null = null;
  const source: FakeSource = {
    starts: 0,
    stops: 0,
    start(onPeakDb) {
      source.starts += 1;
      callback = onPeakDb;
      return () => {
        source.stops += 1;
      };
    },
    emit(peakDb) {
      callback?.(peakDb);
    },
  };
  return source;
}

function setup(options: { mic?: () => boolean; policy?: LevelPolicy } = {}) {
  const clock = { t: 0 };
  const states: LevelState[] = [];
  const monitor = new LevelMonitor({
    now: () => clock.t,
    micActive: options.mic ?? (() => true),
    onState: (state) => states.push(state),
    ...(options.policy ? { policy: options.policy } : {}),
  });
  /** One reading every 100 ms for `seconds`. */
  const run = (source: FakeSource, seconds: number, peakDb: number): void => {
    for (let i = 0; i < seconds * 10; i += 1) {
      source.emit(peakDb);
      clock.t += 100;
    }
  };
  return { monitor, states, clock, run };
}

describe("level monitor", () => {
  it("reports only changes, not every sample", () => {
    const { monitor, states, run } = setup();
    const source = fakeSource();
    monitor.attach(source);
    run(source, 20, -40); // 200 readings
    expect(states).toEqual(["quiet"]);
  });

  it("stays silent while everything is fine", () => {
    const { monitor, states, run } = setup();
    const source = fakeSource();
    monitor.attach(source);
    run(source, 30, -20);
    expect(states).toEqual([]);
  });

  it("switching the source keeps the policy state: no repeat, no reset, and the old source is stopped", () => {
    const { monitor, states, run } = setup();
    const preview = fakeSource();
    const recorder = fakeSource();
    monitor.attach(preview);
    run(preview, 9, -40);
    expect(states).toEqual(["quiet"]);

    monitor.attach(recorder);
    expect(preview.stops).toBe(1);
    expect(recorder.starts).toBe(1);

    run(recorder, 5, -40); // same quiet speech on the new stream
    expect(states).toEqual(["quiet"]); // not reported again, not reset to ok and back

    run(recorder, 6, -20); // the user fixed the gain
    expect(states).toEqual(["quiet", "ok"]);
  });

  it("readings that a stopped source still delivers are ignored", () => {
    const { monitor, states, run } = setup();
    const preview = fakeSource();
    const recorder = fakeSource();
    monitor.attach(preview);
    run(preview, 9, -40);
    monitor.attach(recorder);
    run(recorder, 1, -40);
    run(preview, 20, -20); // late callbacks of the old graph
    expect(states).toEqual(["quiet"]);
  });

  it("attach(null) stops the source and nothing more is reported until a new one is attached", () => {
    const { monitor, states, run } = setup();
    const source = fakeSource();
    monitor.attach(source);
    run(source, 5, -40);
    monitor.attach(null);
    expect(source.stops).toBe(1);
    run(source, 10, -40); // late callbacks
    expect(states).toEqual([]);

    const again = fakeSource();
    monitor.attach(again);
    expect(again.starts).toBe(1);
  });

  it("stop() stops the source exactly once and later attach calls are ignored", () => {
    const { monitor, run } = setup();
    const source = fakeSource();
    monitor.attach(source);
    monitor.stop();
    monitor.stop();
    expect(source.stops).toBe(1);
    run(source, 1, -20);

    const late = fakeSource();
    monitor.attach(late);
    expect(late.starts).toBe(0);
  });

  it("asks for the call mic state at every reading: a muted mic is not 'silent'", () => {
    let mic = false;
    const { monitor, states, run } = setup({ mic: () => mic });
    const source = fakeSource();
    monitor.attach(source);
    run(source, 10, -90);
    expect(states).toEqual([]);

    mic = true;
    run(source, 8, -90);
    expect(states).toEqual(["silent"]);
  });

  it("uses the injected policy, so its state is the reported one", () => {
    const policy = new LevelPolicy();
    const { monitor, run } = setup({ policy });
    const source = fakeSource();
    monitor.attach(source);
    run(source, 9, -90);
    expect(policy.state).toBe("silent");
  });

  it("timestamps readings with the injected clock: a stalled clock (tab pause) restarts the window", () => {
    const { monitor, states, clock, run } = setup();
    const source = fakeSource();
    monitor.attach(source);
    run(source, 4, -90);
    clock.t += 60_000; // the tab was frozen for a minute
    run(source, 4, -90);
    expect(states).toEqual([]); // 4 s + 4 s is not 6 consecutive seconds
    run(source, 4, -90);
    expect(states).toEqual(["silent"]);
  });
});

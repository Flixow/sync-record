import { describe, expect, it } from "vitest";
import { isBenignPlayError, MediaMonitor, STALL_FAIL_MS, type MediaState, type MediaTimers } from "../../src/web/lib/media-watch.js";

function setup(): { monitor: MediaMonitor; states: MediaState[]; advance(ms: number): void } {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const fake: MediaTimers = {
    set(fn, ms) {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clear: (handle) => void timers.delete(handle as number),
  };
  const states: MediaState[] = [];
  return {
    monitor: new MediaMonitor((state) => states.push(state), STALL_FAIL_MS, fake),
    states,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
  };
}

describe("the load state of a media element", () => {
  it("is loading from the source until the metadata, then ok", () => {
    const { monitor, states } = setup();
    monitor.start();
    monitor.loaded();
    expect(states).toEqual(["loading", "ok"]);
  });

  it("fails at once on an error and recovers only when data arrives", () => {
    const { monitor, states } = setup();
    monitor.start();
    monitor.fail();
    monitor.progress();
    expect(monitor.state).toBe("failed");
    monitor.loaded();
    expect(states).toEqual(["loading", "failed", "ok"]);
  });

  it("fails when the first load stalls for longer than the limit, and late data clears it", () => {
    const { monitor, advance } = setup();
    monitor.start();
    monitor.stalled();
    advance(STALL_FAIL_MS - 1);
    expect(monitor.state).toBe("loading");
    advance(1);
    expect(monitor.state).toBe("failed");
    monitor.loaded();
    expect(monitor.state).toBe("ok");
  });

  it("does not fail while data keeps arriving during a stall", () => {
    const { monitor, advance } = setup();
    monitor.start();
    monitor.stalled();
    advance(STALL_FAIL_MS - 1000);
    monitor.progress();
    advance(STALL_FAIL_MS - 1000);
    expect(monitor.state).toBe("loading");
  });

  it("ignores a stall of an element that has loaded: a paused, buffered one stalls harmlessly", () => {
    const { monitor, advance } = setup();
    monitor.start();
    monitor.loaded();
    monitor.stalled();
    advance(STALL_FAIL_MS * 2);
    expect(monitor.state).toBe("ok");
  });

  it("fails when playback starves for too long and recovers when it plays again", () => {
    const { monitor, advance } = setup();
    monitor.start();
    monitor.loaded();
    monitor.waiting();
    advance(STALL_FAIL_MS);
    expect(monitor.state).toBe("failed");
    monitor.loaded();
    expect(monitor.state).toBe("ok");
  });

  it("does not fail when playback resumes within the limit", () => {
    const { monitor, advance } = setup();
    monitor.start();
    monitor.loaded();
    monitor.waiting();
    advance(STALL_FAIL_MS - 1);
    monitor.loaded();
    advance(STALL_FAIL_MS);
    expect(monitor.state).toBe("ok");
  });

  it("a new source cancels a running stall clock", () => {
    const { monitor, advance } = setup();
    monitor.start();
    monitor.stalled();
    advance(STALL_FAIL_MS - 1);
    monitor.start();
    advance(STALL_FAIL_MS - 1);
    expect(monitor.state).toBe("loading");
  });
});

describe("a refused play()", () => {
  it("is harmless when the person paused or the browser wants a click first", () => {
    expect(isBenignPlayError(new DOMException("interrupted", "AbortError"))).toBe(true);
    expect(isBenignPlayError(new DOMException("needs a gesture", "NotAllowedError"))).toBe(true);
  });

  it("says the media cannot play for any other reason", () => {
    expect(isBenignPlayError(new DOMException("no source", "NotSupportedError"))).toBe(false);
    expect(isBenignPlayError("boom")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { MediaTokenKeeper, REFRESH_LEAD_MS, RETRY_BASE_MS, RETRY_MAX_MS, refreshDelayMs, retryDelayMs, withToken, type Clock, type MediaTokenGrant } from "../../src/web/lib/media-token.js";

/** A clock whose timers run only when the test advances it. */
function fakeClock(start: number): Clock & { advance(ms: number): void; jump(ms: number): void; pending(): number } {
  let now = start;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
    jump(ms) {
      now += ms;
    },
    pending: () => timers.size,
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const HOUR = 3_600_000;

describe("when the media token is renewed", () => {
  it("waits until ten minutes before the end, and asks at once when that moment has passed", () => {
    expect(refreshDelayMs(1_000_000 + HOUR, 1_000_000)).toBe(HOUR - REFRESH_LEAD_MS);
    expect(refreshDelayMs(1_000_000 + REFRESH_LEAD_MS - 1, 1_000_000)).toBe(0);
    expect(refreshDelayMs(500, 1_000_000)).toBe(0);
  });

  it("backs off after failures up to a ceiling", () => {
    expect([1, 2, 3].map(retryDelayMs)).toEqual([RETRY_BASE_MS, RETRY_BASE_MS * 2, RETRY_BASE_MS * 4]);
    expect(retryDelayMs(40)).toBe(RETRY_MAX_MS);
  });
});

describe("the media token keeper", () => {
  const grantsFrom = (clock: Clock, ttlMs: number): { calls: () => number; fetchGrant: () => Promise<MediaTokenGrant> } => {
    let calls = 0;
    return {
      calls: () => calls,
      fetchGrant: async () => {
        calls += 1;
        return { mediaToken: `t${calls}`, expiresAtMs: clock.now() + ttlMs };
      },
    };
  };

  it("renews on its own before the token runs out, so later URLs carry the new one", async () => {
    const clock = fakeClock(0);
    const source = grantsFrom(clock, 12 * HOUR);
    const keeper = new MediaTokenKeeper(source.fetchGrant, clock);
    await keeper.refresh();
    expect(keeper.token).toBe("t1");
    clock.advance(12 * HOUR - REFRESH_LEAD_MS - 1);
    await flush();
    expect(keeper.token).toBe("t1");
    clock.advance(1);
    await flush();
    expect(keeper.token).toBe("t2");
    keeper.dispose();
  });

  it("shares one request between concurrent callers", async () => {
    const clock = fakeClock(0);
    const source = grantsFrom(clock, HOUR);
    const keeper = new MediaTokenKeeper(source.fetchGrant, clock);
    await Promise.all([keeper.refresh(), keeper.refresh(), keeper.refresh()]);
    expect(source.calls()).toBe(1);
    keeper.dispose();
  });

  it("retries a failed first request instead of staying without a token", async () => {
    const clock = fakeClock(0);
    let fail = true;
    const keeper = new MediaTokenKeeper(async () => {
      if (fail) throw new Error("offline");
      return { mediaToken: "late", expiresAtMs: clock.now() + HOUR };
    }, clock);
    expect(await keeper.refresh()).toBe(false);
    expect(keeper.token).toBe("");
    expect(keeper.due()).toBe(true);
    fail = false;
    clock.advance(RETRY_BASE_MS);
    await flush();
    expect(keeper.token).toBe("late");
    expect(keeper.due()).toBe(false);
    keeper.dispose();
  });

  it("renews when a sleeping tab wakes past the renewal point, and not before", async () => {
    const clock = fakeClock(0);
    const source = grantsFrom(clock, HOUR);
    const keeper = new MediaTokenKeeper(source.fetchGrant, clock);
    await keeper.refresh();
    keeper.wake();
    await flush();
    expect(source.calls()).toBe(1);
    // the tab's timer did not run while it slept: the clock jumps past the renewal point without firing it
    const asleep = fakeClock(0);
    const sleeper = grantsFrom(asleep, HOUR);
    const slept = new MediaTokenKeeper(sleeper.fetchGrant, asleep);
    await slept.refresh();
    asleep.jump(HOUR - 1000);
    slept.wake();
    await flush();
    expect(sleeper.calls()).toBe(2);
    keeper.dispose();
    slept.dispose();
  });

  it("stops asking once disposed", async () => {
    const clock = fakeClock(0);
    const source = grantsFrom(clock, HOUR);
    const keeper = new MediaTokenKeeper(source.fetchGrant, clock);
    await keeper.refresh();
    keeper.dispose();
    expect(clock.pending()).toBe(0);
    expect(await keeper.refresh()).toBe(false);
    expect(source.calls()).toBe(1);
  });
});

describe("a media URL with a new token", () => {
  it("replaces the token and keeps the other parameters", () => {
    expect(withToken("/api/sessions/s/project/media/proxies/mix.m4a?token=old&v=7", "new")).toBe("/api/sessions/s/project/media/proxies/mix.m4a?v=7&token=new");
  });

  it("drops an earlier cache-busting value and adds a new one", () => {
    expect(withToken("/m?token=a&r=1&v=2", "b", 99)).toBe("/m?v=2&token=b&r=99");
  });

  it("encodes the token", () => {
    expect(withToken("/m?token=a", "x.y/z+1")).toBe("/m?token=x.y%2Fz%2B1");
  });

  it("adds the token to a URL that has none", () => {
    expect(withToken("/m", "t")).toBe("/m?token=t");
  });
});

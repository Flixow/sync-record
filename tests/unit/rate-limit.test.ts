import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/server/errors.js";
import { clientAddress, createRateLimits, enforce, RateLimiter } from "../../src/server/rate-limit.js";
import { manualClock } from "./helpers.js";

function limiter(limit: number, windowMs: number, maxKeys = 100) {
  const clock = manualClock(1_000_000);
  return { clock, limiter: new RateLimiter({ limit, windowMs, maxKeys, now: clock.now }) };
}

describe("RateLimiter", () => {
  it("allows exactly N attempts in a window and refuses the N+1th with the time to wait", () => {
    const { limiter: l, clock } = limiter(3, 60_000);
    expect([l.take("a"), l.take("a"), l.take("a")].every((d) => d.allowed)).toBe(true);
    clock.advance(10_000);
    const refused = l.take("a");
    expect(refused).toEqual({ allowed: false, retryAfterMs: 50_000 }); // the first attempt leaves the window 60 s after it was made
  });

  it("slides: the window frees one slot at a time, and a refused attempt is not counted", () => {
    const { limiter: l, clock } = limiter(2, 60_000);
    expect(l.take("a").allowed).toBe(true); // t=0
    clock.advance(30_000);
    expect(l.take("a").allowed).toBe(true); // t=30
    clock.advance(29_999);
    expect(l.take("a")).toEqual({ allowed: false, retryAfterMs: 1 }); // t=59.999: the first is still inside
    clock.advance(1);
    expect(l.take("a").allowed).toBe(true); // t=60: the first fell out, the refused attempt left no trace
    expect(l.take("a")).toEqual({ allowed: false, retryAfterMs: 30_000 });
  });

  it("counts every key on its own", () => {
    const { limiter: l } = limiter(1, 60_000);
    expect(l.take("a").allowed).toBe(true);
    expect(l.take("a").allowed).toBe(false);
    expect(l.take("b").allowed).toBe(true);
  });

  it("stays bounded under a flood of distinct keys and forgets the least recently used first", () => {
    const { limiter: l } = limiter(1, 60_000, 50);
    for (let i = 0; i < 10_000; i += 1) l.take(`address-${i}`);
    expect(l.size).toBe(50);
    // the newest keys are still limited, the oldest were evicted and start fresh
    expect(l.take("address-9999").allowed).toBe(false);
    expect(l.take("address-0").allowed).toBe(true);
  });

  it("drops expired keys before evicting live ones", () => {
    const { limiter: l, clock } = limiter(1, 1000, 3);
    l.take("old-1");
    l.take("old-2");
    clock.advance(5000);
    l.take("live-1");
    l.take("live-2"); // size 4 > 3: both expired keys go, nothing live is evicted
    expect(l.size).toBe(2);
    expect(l.take("live-1").allowed).toBe(false);
  });
});

describe("enforce", () => {
  it("throws a 429 rate_limited with Retry-After in whole seconds, rounded up", () => {
    const { limiter: l, clock } = limiter(1, 60_000);
    enforce(l, "k");
    clock.advance(500);
    try {
      enforce(l, "k");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const http = error as HttpError;
      expect(http.status).toBe(429);
      expect(http.code).toBe("rate_limited");
      expect(http.headers["retry-after"]).toBe("60"); // 59.5 s rounds up
    }
  });

  it("does nothing when the limit is switched off", () => {
    const limits = createRateLimits(false, manualClock().now);
    for (let i = 0; i < 1000; i += 1) enforce(limits.joinPerAddress, "a");
  });
});

describe("createRateLimits (the limits of D4)", () => {
  it("allows 10 joins a minute per address, 30 per 10 minutes per session, 30 call tokens a minute per participant and 10 sessions an hour per address", () => {
    const clock = manualClock();
    const limits = createRateLimits(true, clock.now);
    const burst = (l: RateLimiter | null, count: number): number => {
      let allowed = 0;
      for (let i = 0; i < count; i += 1) if (l?.take("k").allowed) allowed += 1;
      return allowed;
    };
    expect(burst(limits.joinPerAddress, 50)).toBe(10);
    expect(burst(limits.joinPerSession, 50)).toBe(30);
    expect(burst(limits.callTokenPerParticipant, 50)).toBe(30);
    expect(burst(limits.createPerAddress, 50)).toBe(10);
    clock.advance(60_000);
    expect(burst(limits.joinPerAddress, 50)).toBe(10); // a minute later the address may join again
    expect(burst(limits.createPerAddress, 50)).toBe(0); // but an hour has not passed for sessions
  });
});

describe("clientAddress", () => {
  const request = (headers: Record<string, string | string[]>, remote = "203.0.113.9") => ({ headers, socket: { remoteAddress: remote } }) as unknown as Parameters<typeof clientAddress>[0];

  it("ignores X-Forwarded-For unless the proxy is trusted: anybody can send that header", () => {
    expect(clientAddress(request({ "x-forwarded-for": "198.51.100.1" }), false)).toBe("203.0.113.9");
  });

  it("uses the left-most entry when the proxy is trusted", () => {
    expect(clientAddress(request({ "x-forwarded-for": "198.51.100.1, 10.0.0.2, 10.0.0.3" }), true)).toBe("198.51.100.1");
    expect(clientAddress(request({ "x-forwarded-for": ["198.51.100.7"] }), true)).toBe("198.51.100.7");
  });

  it("falls back on the socket when the header is absent or empty, and strips the IPv4-mapped prefix", () => {
    expect(clientAddress(request({}), true)).toBe("203.0.113.9");
    expect(clientAddress(request({ "x-forwarded-for": " " }), true)).toBe("203.0.113.9");
    expect(clientAddress(request({}, "::ffff:192.0.2.4"), false)).toBe("192.0.2.4");
  });
});

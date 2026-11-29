import type { IncomingMessage } from "node:http";
import { HttpError } from "./errors.js";
import type { Clock } from "./clock.js";

export interface RateLimiterOptions {
  /** Attempts allowed per key inside any window of `windowMs`. */
  limit: number;
  windowMs: number;
  /** Keys remembered at once. Past this the oldest-used keys are evicted, so memory stays bounded whatever the traffic. */
  maxKeys: number;
  now: Clock;
}

export type RateDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

/**
 * Sliding window log, one bucket per key. An allowed attempt is recorded, a refused one is not (so hammering a refused
 * endpoint does not extend the ban, and `retryAfterMs` is exact). Memory: at most `maxKeys` buckets of at most `limit`
 * timestamps; expired buckets are dropped first, then the least recently used.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(private readonly options: RateLimiterOptions) {}

  take(key: string): RateDecision {
    const { limit, windowMs, now } = this.options;
    const at = now();
    const bucket = (this.buckets.get(key) ?? []).filter((stamp) => stamp > at - windowMs);
    this.buckets.delete(key); // re-inserted below: Map order doubles as the recency order
    if (bucket.length >= limit) {
      this.buckets.set(key, bucket);
      return { allowed: false, retryAfterMs: Math.max(1, (bucket[0] as number) + windowMs - at) };
    }
    bucket.push(at);
    this.buckets.set(key, bucket);
    this.evict(at);
    return { allowed: true };
  }

  /** Number of keys currently remembered (observable for tests and metrics). */
  get size(): number {
    return this.buckets.size;
  }

  private evict(at: number): void {
    const { maxKeys, windowMs } = this.options;
    if (this.buckets.size <= maxKeys) return;
    for (const [key, bucket] of this.buckets) {
      if ((bucket.at(-1) as number) <= at - windowMs) this.buckets.delete(key);
    }
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= maxKeys) break;
      this.buckets.delete(key);
    }
  }
}

const MAX_KEYS = 10_000;
const MINUTE = 60_000;

/** The limits of D4. Every field is null when `RATE_LIMIT=off`. */
export interface RateLimits {
  joinPerAddress: RateLimiter | null;
  joinPerSession: RateLimiter | null;
  callTokenPerParticipant: RateLimiter | null;
  createPerAddress: RateLimiter | null;
}

export function createRateLimits(enabled: boolean, now: Clock): RateLimits {
  if (!enabled) return { joinPerAddress: null, joinPerSession: null, callTokenPerParticipant: null, createPerAddress: null };
  const make = (limit: number, windowMs: number): RateLimiter => new RateLimiter({ limit, windowMs, maxKeys: MAX_KEYS, now });
  return {
    joinPerAddress: make(10, MINUTE),
    joinPerSession: make(30, 10 * MINUTE),
    callTokenPerParticipant: make(30, MINUTE),
    createPerAddress: make(10, 60 * MINUTE),
  };
}

/** Counts one attempt on `limiter` (when there is one); a refusal is a 429 `rate_limited` with `Retry-After` in whole seconds. */
export function enforce(limiter: RateLimiter | null, key: string): void {
  if (limiter === null) return;
  const decision = limiter.take(key);
  if (decision.allowed) return;
  const seconds = Math.ceil(decision.retryAfterMs / 1000);
  throw new HttpError(429, "rate_limited", { retryAfterSeconds: seconds }, { "retry-after": String(seconds) });
}

/**
 * The address a request counts against: the socket peer, or, only with TRUST_PROXY=on (a reverse proxy we control sets the
 * header), the left-most `X-Forwarded-For` entry. Without it the header is attacker controlled and is ignored.
 */
export function clientAddress(req: Pick<IncomingMessage, "headers" | "socket">, trustProxy: boolean): string {
  const socket = (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
  if (!trustProxy) return socket;
  const header = req.headers["x-forwarded-for"];
  const first = (Array.isArray(header) ? header[0] : header)?.split(",")[0]?.trim().replace(/^::ffff:/, "");
  return first ? first.slice(0, 64) : socket;
}

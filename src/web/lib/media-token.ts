/** What the server answers to a request for a media token (`POST /media-token`). */
export interface MediaTokenGrant {
  mediaToken: string;
  expiresAtMs: number;
}

/** The token is renewed this long before it runs out, so a media request that starts a little before the end still carries a valid one. */
export const REFRESH_LEAD_MS = 10 * 60_000;
/** The wait before asking again after a failed request; it doubles on each failure up to `RETRY_MAX_MS`. */
export const RETRY_BASE_MS = 5_000;
export const RETRY_MAX_MS = 5 * 60_000;
/** The longest delay a browser timer takes (a larger one fires at once). */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface Clock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The delay before the next renewal: until `REFRESH_LEAD_MS` before the end, at once when that moment has passed. */
export const refreshDelayMs = (expiresAtMs: number, nowMs: number): number => Math.max(0, expiresAtMs - REFRESH_LEAD_MS - nowMs);

/** The delay after `failures` failed requests in a row (1 for the first failure). */
export const retryDelayMs = (failures: number): number => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));

/** `url` with the `token` query parameter replaced (and, when `nonce` is given, a `r` parameter that keeps a browser from reusing a failed response). */
export function withToken(url: string, token: string, nonce?: number): string {
  const [path = "", ...rest] = url.split("?");
  const parameters = rest.join("?").split("&").filter((part) => part !== "" && !part.startsWith("token=") && !part.startsWith("r="));
  parameters.push(`token=${encodeURIComponent(token)}`);
  if (nonce !== undefined) parameters.push(`r=${nonce}`);
  return `${path}?${parameters.join("&")}`;
}

/**
 * The media token of the page: kept fresh instead of fetched once. It is asked for again `REFRESH_LEAD_MS` before it expires, when a tab
 * that slept past that point comes back (`wake`), and on demand (`refresh`, when a media request was refused). A failed request is retried
 * with a growing wait, never dropped: media URLs built afterwards use whatever token is current.
 */
export class MediaTokenKeeper {
  private current = "";
  private expiresAtMs = 0;
  private timer: unknown = null;
  private inflight: Promise<boolean> | null = null;
  private failures = 0;
  private disposed = false;

  constructor(
    private readonly fetchGrant: () => Promise<MediaTokenGrant>,
    private readonly clock: Clock = realClock,
  ) {}

  /** The token to put in a URL now (empty until the first request has succeeded). */
  get token(): string {
    return this.current;
  }

  /** The token is missing, expired or within `REFRESH_LEAD_MS` of expiring. */
  due(): boolean {
    return this.current === "" || this.clock.now() >= this.expiresAtMs - REFRESH_LEAD_MS;
  }

  /** Asks for a new token; concurrent callers share one request. Resolves to whether a token was obtained. */
  refresh(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    this.inflight ??= this.fetchGrant().then(
      (grant) => {
        this.inflight = null;
        this.failures = 0;
        this.current = grant.mediaToken;
        this.expiresAtMs = grant.expiresAtMs;
        this.schedule(refreshDelayMs(grant.expiresAtMs, this.clock.now()));
        return true;
      },
      () => {
        this.inflight = null;
        this.failures += 1;
        this.schedule(retryDelayMs(this.failures));
        return false;
      },
    );
    return this.inflight;
  }

  /** The page became visible again: timers of a hidden tab run late or not at all, so renew now when the moment has passed. */
  wake(): void {
    if (this.due()) void this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) this.clock.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    if (this.disposed) return;
    if (this.timer !== null) this.clock.clearTimer(this.timer);
    this.timer = this.clock.setTimer(() => {
      this.timer = null;
      void this.refresh();
    }, Math.min(delayMs, MAX_TIMER_MS));
  }
}

/** What a media element shows the person: still loading its first data, unable to, or fine. */
export type MediaState = "loading" | "failed" | "ok";

/** A load or a stretch of waiting that brings no data for this long is called failed (the person can retry; late data clears it again). */
export const STALL_FAIL_MS = 15_000;

export interface MediaTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: MediaTimers = {
  set: (fn, ms) => globalThis.setTimeout(fn, ms),
  clear: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The state machine behind the "loading / failed" label of a media element, kept apart from the DOM so its edges are testable.
 * `loading` lasts from `start` (a source was set) to the first metadata. An error fails at once; stalling (no data, or playback starved)
 * fails after `STALL_FAIL_MS` without progress. Only `loaded` (metadata, enough data, playback moving) clears a failure.
 */
export class MediaMonitor {
  private current: MediaState = "ok";
  private timer: unknown = null;

  constructor(
    private readonly onChange: (state: MediaState) => void,
    private readonly stallMs = STALL_FAIL_MS,
    private readonly timers: MediaTimers = realTimers,
  ) {}

  get state(): MediaState {
    return this.current;
  }

  /** A source was set (first load or a retry). */
  start(): void {
    this.disarm();
    this.set("loading");
  }

  /** No source: nothing to wait for. */
  idle(): void {
    this.disarm();
    this.set("ok");
  }

  loaded(): void {
    this.disarm();
    this.set("ok");
  }

  fail(): void {
    this.disarm();
    this.set("failed");
  }

  /** The browser reports the fetch is not getting data (`stalled`): counts only while the first load is pending; a paused, buffered element stalls harmlessly. */
  stalled(): void {
    if (this.current === "loading") this.arm(false);
  }

  /** Playback ran out of data (`waiting`). */
  waiting(): void {
    if (this.current !== "failed") this.arm(false);
  }

  /** Data arrived (`progress`): the stall clock starts again, but only when one is running. */
  progress(): void {
    if (this.timer !== null) this.arm(true);
  }

  dispose(): void {
    this.disarm();
  }

  private arm(restart: boolean): void {
    if (this.timer !== null && !restart) return;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.set("failed");
    }, this.stallMs);
  }

  private disarm(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private set(next: MediaState): void {
    if (next === this.current) return;
    this.current = next;
    this.onChange(next);
  }
}

/** A `play()` rejection that says nothing about the media: the person paused or the browser wants a click first. */
export const isBenignPlayError = (error: unknown): boolean => error instanceof Error && (error.name === "AbortError" || error.name === "NotAllowedError");

export interface MediaWatch {
  monitor: MediaMonitor;
  dispose(): void;
}

/** Feeds the events of `element` to a `MediaMonitor`. The owner calls `monitor.start()` whenever it sets a source. */
export function watchMedia(element: HTMLMediaElement, onChange: (state: MediaState) => void): MediaWatch {
  const monitor = new MediaMonitor(onChange);
  const handlers: [string, () => void][] = [
    ["loadedmetadata", () => monitor.loaded()],
    ["canplay", () => monitor.loaded()],
    ["playing", () => monitor.loaded()],
    // an element whose source was removed reports nothing worth showing
    ["error", () => (element.getAttribute("src") ? monitor.fail() : undefined)],
    ["stalled", () => monitor.stalled()],
    ["waiting", () => monitor.waiting()],
    ["progress", () => monitor.progress()],
  ];
  for (const [type, handler] of handlers) element.addEventListener(type, handler);
  return {
    monitor,
    dispose() {
      monitor.dispose();
      for (const [type, handler] of handlers) element.removeEventListener(type, handler);
    },
  };
}

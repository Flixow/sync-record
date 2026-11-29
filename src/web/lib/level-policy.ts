/**
 * Live mic level policy (ADR 0001, D9). Pure: it only sees the samples it is
 * given, time comes from `LevelSample.atMs`. It never touches the recording.
 */

/** What the level monitor reports to the room page. */
export type LevelState = "ok" | "silent" | "quiet" | "clipping";

/** One reading of the recorded mic. */
export interface LevelSample {
  /** Monotonic time of the reading in milliseconds. */
  atMs: number;
  /** Peak over the sampling interval in dBFS (<= 0; -Infinity is allowed). */
  peakDb: number;
  /** True while the call mic is unmuted (a host mute or a self mute makes it false). */
  micActive: boolean;
}

/** Every number of the policy, in one place. Decibels are dBFS, windows are whole seconds. */
export const LEVEL_THRESHOLDS = {
  /** Samples are aggregated into buckets of this length. */
  bucketMs: 1000,
  /** A pause between two samples longer than this resets the window instead of inventing seconds. */
  maxGapMs: 3000,
  /** A reported state is kept at least this long before it may change again. */
  minHoldMs: 4000,

  /** silent: every second below this ... */
  silentBelowDb: -60,
  /** ... for this many seconds, with the mic active in all of them. */
  silentSeconds: 6,
  /** silent ends when at least `silentExitSeconds` of the last `silentExitWindowSeconds` exceed this. */
  silentExitAboveDb: -55,
  silentExitWindowSeconds: 3,
  silentExitSeconds: 2,

  /** quiet: speech is present when the window peak is above this (below it is only noise floor) ... */
  speechAboveDb: -50,
  /** ... and every peak of the window stays below this ... */
  quietBelowDb: -32,
  /** ... over this many seconds. */
  quietSeconds: 8,
  /** quiet ends when the window peak reaches this ... */
  quietExitAtDb: -28,
  /** ... or when the window peak falls back to this or below (nobody is talking any more). */
  quietNoSpeechAtOrBelowDb: -53,

  /** clipping: a second counts when its peak is above this ... */
  clipAboveDb: -1,
  /** ... in at least `clipEnterSeconds` of the last `clipWindowSeconds`. */
  clipWindowSeconds: 10,
  clipEnterSeconds: 3,
  /** clipping ends only when at most this many of those seconds still count. */
  clipExitSeconds: 1,
} as const;

interface Bucket {
  peakDb: number;
  micActive: boolean;
}

const T = LEVEL_THRESHOLDS;

/**
 * Turns a stream of level samples into one reported state.
 *
 * Decisions use only completed one-second buckets: the second a sample belongs
 * to is still open and is never counted. Entering a state is easier than
 * leaving it (hysteresis) and a state is held for `minHoldMs` so a warning
 * cannot flap. Priority when several hold: clipping, silent, quiet.
 */
export class LevelPolicy {
  private reported: LevelState = "ok";
  private changedAtMs = Number.NEGATIVE_INFINITY;
  private lastAtMs: number | null = null;
  private openSecond = 0;
  private open: Bucket | null = null;
  /** Completed buckets by absolute second. */
  private readonly buckets = new Map<number, Bucket>();

  /** The currently reported state. */
  get state(): LevelState {
    return this.reported;
  }

  /** Forgets every sample and returns to `ok`. */
  reset(): void {
    this.reported = "ok";
    this.changedAtMs = Number.NEGATIVE_INFINITY;
    this.lastAtMs = null;
    this.open = null;
    this.buckets.clear();
  }

  /** Adds a sample and returns the (possibly unchanged) reported state. */
  push(sample: LevelSample): LevelState {
    const { atMs } = sample;
    if (this.lastAtMs !== null && (atMs < this.lastAtMs || atMs - this.lastAtMs > T.maxGapMs)) this.reset();
    this.lastAtMs = atMs;

    const second = Math.floor(atMs / T.bucketMs);
    const peakDb = Number.isNaN(sample.peakDb) ? Number.NEGATIVE_INFINITY : sample.peakDb;
    if (this.open !== null && second !== this.openSecond) {
      this.buckets.set(this.openSecond, this.open);
      this.open = null;
    }
    if (this.open === null) {
      this.openSecond = second;
      this.open = { peakDb, micActive: sample.micActive };
    } else {
      this.open.peakDb = Math.max(this.open.peakDb, peakDb);
      this.open.micActive = this.open.micActive && sample.micActive;
    }
    for (const key of this.buckets.keys()) if (key < second - T.clipWindowSeconds) this.buckets.delete(key);

    const wanted = this.evaluate(second);
    if (wanted !== this.reported && atMs - this.changedAtMs >= T.minHoldMs) {
      this.reported = wanted;
      this.changedAtMs = atMs;
    }
    return this.reported;
  }

  /** The state the buckets ask for right now, before the hold time. */
  private evaluate(second: number): LevelState {
    const last = (count: number): (Bucket | undefined)[] => {
      const found: (Bucket | undefined)[] = [];
      for (let back = 1; back <= count; back += 1) found.push(this.buckets.get(second - back));
      return found; // newest first
    };
    const present = (list: (Bucket | undefined)[]): Bucket[] => list.filter((bucket): bucket is Bucket => bucket !== undefined);

    const clipSeconds = present(last(T.clipWindowSeconds)).filter((bucket) => bucket.peakDb > T.clipAboveDb).length;
    const clipping = this.reported === "clipping" ? clipSeconds > T.clipExitSeconds : clipSeconds >= T.clipEnterSeconds;
    if (clipping) return "clipping";

    const silentWindow = last(T.silentSeconds);
    let silent: boolean;
    if (this.reported === "silent") {
      const newest = silentWindow[0];
      const recent = present(last(T.silentExitWindowSeconds)).filter((bucket) => bucket.peakDb > T.silentExitAboveDb).length;
      silent = newest !== undefined && newest.micActive && recent < T.silentExitSeconds;
    } else {
      const full = present(silentWindow);
      silent = full.length === T.silentSeconds && full.every((bucket) => bucket.micActive && bucket.peakDb < T.silentBelowDb);
    }
    if (silent) return "silent";

    const quietWindow = present(last(T.quietSeconds));
    const windowPeak = quietWindow.reduce((peak, bucket) => Math.max(peak, bucket.peakDb), Number.NEGATIVE_INFINITY);
    const quiet =
      this.reported === "quiet"
        ? quietWindow.length > 0 && windowPeak > T.quietNoSpeechAtOrBelowDb && windowPeak < T.quietExitAtDb
        : quietWindow.length === T.quietSeconds && windowPeak > T.speechAboveDb && windowPeak < T.quietBelowDb;
    return quiet ? "quiet" : "ok";
  }
}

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
  /** Peak of the recorded (raw) mic over the sampling interval in dBFS (<= 0; -Infinity is allowed). */
  peakDb: number;
  /** True while the call mic is unmuted (a host mute or a self mute makes it false). */
  micActive: boolean;
  /**
   * Peak of the call's own echo-cancelled capture of the same mic over the same interval, when the call sends one (no headphones).
   * The raw mic also hears the others coming out of the speakers; this capture has them removed, so it tells whether the person
   * speaks. Absent: the raw peak alone decides whether somebody speaks.
   */
  speechDb?: number;
  /** False when the reading did not see all the audio since the previous one (timers throttled, a busy page): its peak may be too low. */
  covered?: boolean;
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

  /**
   * quiet looks at the seconds in which the person speaks. With the call's echo-cancelled capture, a second is speech when that
   * capture peaks above this (it has auto gain: speech of any usable level peaks far above it, the others' voices from the speakers
   * and steady noise are removed) ...
   */
  speechGateAboveDb: -40,
  /**
   * ... without it (headphones, no call), when the raw peak is above this (below it is only noise floor). Kept from the first rule:
   * a lower one would let steady room noise count as a voice.
   */
  speechAboveDb: -50,
  /** quiet: at least this many speech seconds in the window ... */
  quietSpeechSeconds: 3,
  /**
   * ... and every raw peak of those seconds stays below this. The raw mic has no auto gain: a built-in laptop mic at a normal
   * distance peaks around -40 to -30 dBFS while the call (with auto gain) sounds normal, and post-production lifts a quiet track
   * by up to 48 dB. What stays under this is so far under the others that the lift brings up the room with the voice.
   */
  quietBelowDb: -46,
  /** The window is the last `quietSeconds`; at least `quietObservedSeconds` of them fully observed, and only those are judged. */
  quietSeconds: 8,
  quietObservedSeconds: 6,
  /**
   * quiet ends when a speech second of the window reaches this. A pause does not end it (listening to the others is no reason to
   * think the mic got louder, and the warning would come back at every turn) ...
   */
  quietExitAtDb: -42,
  /** ... unless nobody has spoken for this long. */
  quietIdleExitSeconds: 60,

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
  /** Highest `speechDb` of the second; null when any reading of the second came without one. */
  speechDb: number | null;
  /** Every reading of the second saw all of its audio. */
  covered: boolean;
}

const T = LEVEL_THRESHOLDS;

/** The person speaks in this second: the echo-cancelled call capture says so when there is one, else the raw level. */
const speaking = (bucket: Bucket): boolean => (bucket.speechDb === null ? bucket.peakDb > T.speechAboveDb : bucket.speechDb > T.speechGateAboveDb);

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
  /** The last completed second in which the person spoke. */
  private lastSpeechSecond = Number.NEGATIVE_INFINITY;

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
    this.lastSpeechSecond = Number.NEGATIVE_INFINITY;
  }

  /** Adds a sample and returns the (possibly unchanged) reported state. */
  push(sample: LevelSample): LevelState {
    const { atMs } = sample;
    if (this.lastAtMs !== null && (atMs < this.lastAtMs || atMs - this.lastAtMs > T.maxGapMs)) this.reset();
    this.lastAtMs = atMs;

    const second = Math.floor(atMs / T.bucketMs);
    const peakDb = Number.isNaN(sample.peakDb) ? Number.NEGATIVE_INFINITY : sample.peakDb;
    const speechDb = sample.speechDb === undefined ? null : Number.isNaN(sample.speechDb) ? Number.NEGATIVE_INFINITY : sample.speechDb;
    const covered = sample.covered !== false;
    if (this.open !== null && second !== this.openSecond) {
      this.buckets.set(this.openSecond, this.open);
      // A partly seen second can neither end quiet nor keep it: with only those, it lapses like a pause.
      if (this.open.covered && speaking(this.open)) this.lastSpeechSecond = this.openSecond;
      this.open = null;
    }
    if (this.open === null) {
      this.openSecond = second;
      this.open = { peakDb, micActive: sample.micActive, speechDb, covered };
    } else {
      this.open.peakDb = Math.max(this.open.peakDb, peakDb);
      this.open.micActive = this.open.micActive && sample.micActive;
      this.open.speechDb = this.open.speechDb === null || speechDb === null ? null : Math.max(this.open.speechDb, speechDb);
      this.open.covered = this.open.covered && covered;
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

    // Only fully observed seconds are judged: a reading that missed audio can only make the voice look quieter than it is.
    const quietWindow = present(last(T.quietSeconds));
    const observed = quietWindow.filter((bucket) => bucket.covered);
    const speech = observed.filter(speaking);
    const speechPeak = speech.reduce((peak, bucket) => Math.max(peak, bucket.peakDb), Number.NEGATIVE_INFINITY);
    let quiet: boolean;
    if (this.reported === "quiet") quiet = speech.length > 0 ? speechPeak < T.quietExitAtDb : second - this.lastSpeechSecond <= T.quietIdleExitSeconds;
    else quiet = quietWindow.length === T.quietSeconds && observed.length >= T.quietObservedSeconds && speech.length >= T.quietSpeechSeconds && speechPeak < T.quietBelowDb;
    return quiet ? "quiet" : "ok";
  }
}

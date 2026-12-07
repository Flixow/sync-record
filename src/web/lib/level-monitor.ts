import { LEVEL_THRESHOLDS, LevelPolicy, type LevelState } from "./level-policy.js";

/** What a reading carries besides the raw peak (see `LevelSample`). */
export interface PeakDetail {
  /** Peak of the call's echo-cancelled capture of the same mic over the same interval; absent when there is none. */
  speechDb?: number;
  /** False when the reading did not see all the audio since the previous one. */
  covered: boolean;
}

/** Something that reports the peak level of one audio source until stopped. */
export interface PeakSource {
  /** Starts reporting dBFS peaks (one value per interval); returns the stop function. */
  start(onPeakDb: (peakDb: number, detail?: PeakDetail) => void): () => void;
}

/**
 * Peak source over a MediaStream: an AnalyserNode (never connected to the
 * output) read on a timer. With `speechTrack` (the call's echo-cancelled
 * capture of the same mic) a second analyser on it is read at the same tick.
 * Browser only; the policy and the monitor are tested with fake sources.
 */
export function webAudioPeakSource(stream: MediaStream, speechTrack: MediaStreamTrack | null = null, intervalMs = 100): PeakSource {
  return {
    start(onPeakDb) {
      const context = new AudioContext();
      // Wide enough to cover a whole interval, so a short click between two reads is not missed.
      let size = 256;
      while (size < (context.sampleRate * intervalMs) / 1000 && size < 32768) size *= 2;
      const windowMs = (size / context.sampleRate) * 1000;
      const tap = (from: MediaStream) => {
        const input = context.createMediaStreamSource(from);
        const analyser = context.createAnalyser();
        analyser.fftSize = size;
        input.connect(analyser);
        const data = new Float32Array(size);
        const peakDb = (): number => {
          analyser.getFloatTimeDomainData(data);
          let peak = 0;
          for (const value of data) peak = Math.max(peak, Math.abs(value));
          return peak > 0 ? 20 * Math.log10(peak) : Number.NEGATIVE_INFINITY;
        };
        return { input, peakDb };
      };
      const raw = tap(stream);
      const speech = speechTrack ? tap(new MediaStream([speechTrack])) : null;
      void context.resume().catch(() => undefined);
      let lastReadMs: number | null = null;
      const timer = setInterval(() => {
        const nowMs = performance.now();
        // A throttled timer (hidden or covered window, a busy page) reads one analyser window out of a longer stretch of audio.
        const covered = lastReadMs === null || nowMs - lastReadMs <= windowMs;
        lastReadMs = nowMs;
        onPeakDb(raw.peakDb(), speech ? { speechDb: speech.peakDb(), covered } : { covered });
      }, intervalMs);
      return () => {
        clearInterval(timer);
        raw.input.disconnect();
        speech?.input.disconnect();
        void context.close().catch(() => undefined);
      };
    },
  };
}

export interface LevelMonitorOptions {
  /** Monotonic time in milliseconds. */
  now: () => number;
  /** True while the call mic is unmuted. */
  micActive: () => boolean;
  /** Called only when the reported state changes. */
  onState: (state: LevelState) => void;
  /** Called with every reading (about ten a second) after the policy has seen it, with the state the policy reports now. */
  onPeak?: (peakDb: number, state: LevelState) => void;
  /** Injectable for tests. */
  policy?: LevelPolicy;
}

/**
 * Feeds a LevelPolicy from a peak source and reports state changes. The source
 * can be switched (setup preview -> recorder stream) without losing the policy
 * state. Detached for longer than the policy's gap (the recorder stopped and no
 * microphone came back), the state goes back to `ok`: without readings there is
 * nothing to warn about, and a warning from before must not stay up.
 */
export class LevelMonitor {
  private readonly policy: LevelPolicy;
  private stopSource: (() => void) | null = null;
  private stopped = false;
  private reported: LevelState;
  private forgetTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: LevelMonitorOptions) {
    this.policy = opts.policy ?? new LevelPolicy();
    this.reported = this.policy.state;
  }

  /** Switches to `source` (stopping the previous one) keeping the policy state; `null` only detaches. */
  attach(source: PeakSource | null): void {
    this.detach();
    if (this.stopped) return;
    if (source === null) {
      this.forgetTimer = setTimeout(() => this.forget(), LEVEL_THRESHOLDS.maxGapMs);
      return;
    }
    let live = true;
    const stop = source.start((peakDb, detail) => {
      if (!live) return;
      const state = this.policy.push({ atMs: this.opts.now(), peakDb, micActive: this.opts.micActive(), ...detail });
      this.report(state);
      this.opts.onPeak?.(peakDb, state);
    });
    this.stopSource = () => {
      live = false;
      stop();
    };
  }

  /** Stops the source for good; later `attach` calls do nothing. */
  stop(): void {
    this.stopped = true;
    this.detach();
  }

  private report(state: LevelState): void {
    if (state === this.reported) return;
    this.reported = state;
    this.opts.onState(state);
  }

  private forget(): void {
    this.forgetTimer = undefined;
    this.policy.reset();
    this.report(this.policy.state);
  }

  private detach(): void {
    clearTimeout(this.forgetTimer);
    this.forgetTimer = undefined;
    const stop = this.stopSource;
    this.stopSource = null;
    stop?.();
  }
}

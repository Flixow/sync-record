import { LevelPolicy, type LevelState } from "./level-policy.js";

/** Something that reports the peak level of one audio source until stopped. */
export interface PeakSource {
  /** Starts reporting dBFS peaks (one value per interval); returns the stop function. */
  start(onPeakDb: (peakDb: number) => void): () => void;
}

/**
 * Peak source over a MediaStream: an AnalyserNode (never connected to the
 * output) read on a timer. Browser only; the policy and the monitor are tested
 * with fake sources.
 */
export function webAudioPeakSource(stream: MediaStream, intervalMs = 100): PeakSource {
  return {
    start(onPeakDb) {
      const context = new AudioContext();
      const input = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      // Wide enough to cover a whole interval, so a short click between two reads is not missed.
      let size = 256;
      while (size < (context.sampleRate * intervalMs) / 1000 && size < 32768) size *= 2;
      analyser.fftSize = size;
      input.connect(analyser);
      void context.resume().catch(() => undefined);
      const data = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(data);
        let peak = 0;
        for (const value of data) peak = Math.max(peak, Math.abs(value));
        onPeakDb(peak > 0 ? 20 * Math.log10(peak) : Number.NEGATIVE_INFINITY);
      }, intervalMs);
      return () => {
        clearInterval(timer);
        input.disconnect();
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
 * state.
 */
export class LevelMonitor {
  private readonly policy: LevelPolicy;
  private stopSource: (() => void) | null = null;
  private stopped = false;
  private reported: LevelState;

  constructor(private readonly opts: LevelMonitorOptions) {
    this.policy = opts.policy ?? new LevelPolicy();
    this.reported = this.policy.state;
  }

  /** Switches to `source` (stopping the previous one) keeping the policy state; `null` only detaches. */
  attach(source: PeakSource | null): void {
    this.detach();
    if (source === null || this.stopped) return;
    let live = true;
    const stop = source.start((peakDb) => {
      if (!live) return;
      const state = this.policy.push({ atMs: this.opts.now(), peakDb, micActive: this.opts.micActive() });
      if (state !== this.reported) {
        this.reported = state;
        this.opts.onState(state);
      }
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

  private detach(): void {
    const stop = this.stopSource;
    this.stopSource = null;
    stop?.();
  }
}

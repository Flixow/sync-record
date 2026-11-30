/**
 * The gain stage of the microphone the conversation sends. The recorded microphone is raw on purpose (no AGC, no processing), so a
 * microphone that delivers little signal arrives quiet at the others and nothing downstream can add level. This graph sits only
 * between the call's clone of the microphone and what is published: `source -> gain -> limiter -> destination`. The recorder never
 * sees it, and the recorded file is unchanged by it.
 */

/** 0 % mutes the sent microphone; 100 % is no change. */
export const MIC_GAIN_MIN_PERCENT = 0;
export const MIC_GAIN_DEFAULT_PERCENT = 100;
/**
 * +20 dB. A real project had a microphone peaking at -39 dBFS next to one at -3 dBFS (commit 8ebb9c4): a gap of 36 dB, which the
 * +12 dB of 400 % would leave mostly open. The limiter after the gain keeps the loud end from clipping.
 */
export const MIC_GAIN_MAX_PERCENT = 1000;

export function clampPercent(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export const clampMicPercent = (value: number): number => clampPercent(value, MIC_GAIN_MIN_PERCENT, MIC_GAIN_MAX_PERCENT, MIC_GAIN_DEFAULT_PERCENT);

/** Linear gain for a percentage, clamped to the allowed range; anything that is not a number is "no change". */
export function micGainFromPercent(percent: number): number {
  return clampMicPercent(percent) / 100;
}

/** A gain stage in front of what the call publishes. */
export interface MicGainGraph {
  /** The track to publish instead of the clone. */
  readonly track: MediaStreamTrack;
  setGain(percent: number): void;
  /** Stops `track` and closes the audio context. Does not stop the source it was built from. */
  close(): void;
}

/** What the graph needs from the browser; a test passes fakes. */
export interface AudioGraphEnv {
  AudioContext: typeof AudioContext;
  MediaStream: typeof MediaStream;
}

function browserEnv(): AudioGraphEnv | null {
  if (typeof AudioContext === "undefined" || typeof MediaStream === "undefined") return null;
  return { AudioContext, MediaStream };
}

/** A context that stays suspended (autoplay policy) would send silence. */
const RESUME_WAIT_MS = 1500;

/** A limiter, not a compressor: only the peaks that the gain pushed toward full scale are held down. */
const LIMITER = { threshold: -3, knee: 0, ratio: 20, attack: 0.002, release: 0.1 } as const;

/**
 * Builds the graph for `source`. Returns null when it cannot be trusted to carry sound (no Web Audio, the context did not start,
 * no output track, any error): the caller then publishes the clone as it is, so a failure here never silences anyone.
 */
export async function createMicGainGraph(
  source: MediaStreamTrack,
  percent: number,
  env: AudioGraphEnv | null = browserEnv(),
  resumeWaitMs: number = RESUME_WAIT_MS,
): Promise<MicGainGraph | null> {
  if (env === null) return null;
  let context: AudioContext | null = null;
  try {
    context = new env.AudioContext({ latencyHint: "interactive" });
    if (context.state !== "running") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, resumeWaitMs);
      });
      await Promise.race([context.resume().catch(() => undefined), timeout]);
      clearTimeout(timer);
    }
    if (context.state !== "running") {
      void context.close().catch(() => undefined);
      return null;
    }
    const ctx = context;
    const input = ctx.createMediaStreamSource(new env.MediaStream([source]));
    const gain = ctx.createGain();
    gain.gain.value = micGainFromPercent(percent);
    const limiter = ctx.createDynamicsCompressor();
    for (const [name, value] of Object.entries(LIMITER)) (limiter[name as keyof typeof LIMITER] as AudioParam).value = value;
    const output = ctx.createMediaStreamDestination();
    input.connect(gain);
    gain.connect(limiter);
    limiter.connect(output);
    const track = output.stream.getAudioTracks()[0];
    if (!track) {
      void ctx.close().catch(() => undefined);
      return null;
    }
    // A context the browser suspends later (a tab in the background on some platforms) would go silent: bring it back.
    ctx.addEventListener("statechange", () => {
      if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    });
    return {
      track,
      setGain: (next) => gain.gain.setTargetAtTime(micGainFromPercent(next), ctx.currentTime, 0.015),
      close: () => {
        track.stop();
        input.disconnect();
        gain.disconnect();
        limiter.disconnect();
        void ctx.close().catch(() => undefined);
      },
    };
  } catch {
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
    return null;
  }
}

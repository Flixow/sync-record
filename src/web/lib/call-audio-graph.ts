/**
 * The sound stage of the microphone the conversation sends: `source -> [noise suppressor] -> gain -> limiter -> destination`. It sits only
 * between the call's clone of the microphone and what is published; the recorder never sees it, and the recorded file is unchanged by it.
 * The suppressor is RNNoise (`call-denoiser.ts`, S-1218); the gain lets the person turn what the others hear down or up.
 */
import { createDenoiser, DENOISER_SAMPLE_RATE, type Denoiser } from "./call-denoiser.js";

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

/** The sound stage in front of what the call publishes. */
export interface MicGainGraph {
  /** The track to publish instead of the clone. */
  readonly track: MediaStreamTrack;
  /**
   * The microphone after the noise suppressor, before the gain and the mute: what the level monitor reads to tell the person's speech
   * (ADR 0001, D9). The call's capture has no browser noise suppression while the suppressor runs, so its own pauses are not quiet.
   */
  readonly speech: MediaStreamTrack;
  /** True when the stage has the noise suppressor (it was asked for and could be built); `setDenoise` switches it in and out. */
  readonly denoiser: boolean;
  setGain(percent: number): void;
  /** Routes the microphone through the noise suppressor or around it, at once and without re-publishing. No-op without one. */
  setDenoise(on: boolean): void;
  /** Stops `track` and `speech` and closes the audio context. Does not stop the source it was built from. */
  close(): void;
}

export interface MicGraphOptions {
  gainPercent: number;
  /** Build the noise suppressor (into the graph, whether it is used or not). */
  withDenoiser: boolean;
  /** Start with the microphone going through the suppressor; `setDenoise` changes it later. */
  denoise: boolean;
}

/** What the graph needs from the browser; a test passes fakes. */
export interface AudioGraphEnv {
  AudioContext: typeof AudioContext;
  MediaStream: typeof MediaStream;
  /** Builds the noise suppressor in a context; null where it cannot run. */
  denoiser: (context: AudioContext) => Promise<Denoiser | null>;
}

function browserEnv(): AudioGraphEnv | null {
  if (typeof AudioContext === "undefined" || typeof MediaStream === "undefined") return null;
  return { AudioContext, MediaStream, denoiser: createDenoiser };
}

/** A context that stays suspended (autoplay policy) would send silence. */
const RESUME_WAIT_MS = 1500;

/** A limiter, not a compressor: only the peaks that the gain pushed toward full scale are held down. */
const LIMITER = { threshold: -3, knee: 0, ratio: 20, attack: 0.002, release: 0.1 } as const;

/**
 * The graph runs at Opus's own rate, which is also the only rate RNNoise works at. A context left at its default runs at the output
 * device's rate (44.1 kHz measured in Chrome 156 on Linux; a Bluetooth headset in call mode can run its output at 16 or 24 kHz), and every
 * sample sent was resampled to that rate and back to 48 kHz for the encoder.
 */
const CALL_SAMPLE_RATE = DENOISER_SAMPLE_RATE;

/** A one-channel destination: the default is two, which published the voice as a stereo track (S-1218). */
function monoDestination(ctx: AudioContext): MediaStreamAudioDestinationNode {
  const destination = ctx.createMediaStreamDestination();
  destination.channelCount = 1;
  destination.channelCountMode = "explicit";
  destination.channelInterpretation = "speakers";
  return destination;
}

/**
 * Builds the graph for `source`. Returns null when it cannot be trusted to carry sound (no Web Audio, the context did not start,
 * no output track, any error): the caller then publishes the clone as it is, so a failure here never silences anyone. A suppressor
 * that cannot be built leaves the graph without one (`denoiser: false`).
 */
export async function createMicGainGraph(
  source: MediaStreamTrack,
  options: MicGraphOptions,
  env: AudioGraphEnv | null = browserEnv(),
  resumeWaitMs: number = RESUME_WAIT_MS,
): Promise<MicGainGraph | null> {
  if (env === null) return null;
  let context: AudioContext | null = null;
  let denoiser: Denoiser | null = null;
  try {
    context = new env.AudioContext({ latencyHint: "interactive", sampleRate: CALL_SAMPLE_RATE });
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
    denoiser = options.withDenoiser ? await env.denoiser(ctx) : null;
    const input = ctx.createMediaStreamSource(new env.MediaStream([source]));
    const gain = ctx.createGain();
    gain.gain.value = micGainFromPercent(options.gainPercent);
    const limiter = ctx.createDynamicsCompressor();
    for (const [name, value] of Object.entries(LIMITER)) (limiter[name as keyof typeof LIMITER] as AudioParam).value = value;
    const speechOutput = monoDestination(ctx);
    // What is published goes through the gain and the limiter; the speech tap does not.
    const output = monoDestination(ctx);
    const suppressor = denoiser;
    let denoising = suppressor !== null && options.denoise;
    // The suppressor stays connected while it is switched out; without input it adds silence, so switching is a reconnection.
    suppressor?.node.connect(gain);
    suppressor?.node.connect(speechOutput);
    const route = (): void => {
      if (denoising && suppressor) {
        input.connect(suppressor.node);
      } else {
        input.connect(gain);
        input.connect(speechOutput);
      }
    };
    route();
    gain.connect(limiter);
    limiter.connect(output);
    const track = output.stream.getAudioTracks()[0];
    const speech = speechOutput.stream.getAudioTracks()[0];
    if (!track || !speech) {
      suppressor?.destroy();
      void ctx.close().catch(() => undefined);
      return null;
    }
    // A context the browser suspends later (a tab in the background on some platforms) would go silent: bring it back.
    ctx.addEventListener("statechange", () => {
      if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    });
    // While the suppressor is switched out it is left connected to the gain, without input: switching back is a reconnection.
    return {
      track,
      speech,
      denoiser: suppressor !== null,
      setGain: (next) => gain.gain.setTargetAtTime(micGainFromPercent(next), ctx.currentTime, 0.015),
      setDenoise: (on) => {
        if (!suppressor || on === denoising) return;
        denoising = on;
        input.disconnect();
        route();
      },
      close: () => {
        track.stop();
        speech.stop();
        input.disconnect();
        suppressor?.node.disconnect();
        suppressor?.destroy();
        gain.disconnect();
        limiter.disconnect();
        void ctx.close().catch(() => undefined);
      },
    };
  } catch {
    denoiser?.destroy();
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
    return null;
  }
}

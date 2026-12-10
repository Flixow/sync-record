/**
 * The noise suppressor of the microphone the conversation sends (S-1218): RNNoise, a small recurrent network trained on speech and noise
 * (xiph/rnnoise, BSD-3-Clause), compiled to WebAssembly (shiguredo/rnnoise-wasm, Apache-2.0) and run in an AudioWorklet by
 * `@sapphi-red/web-noise-suppressor` (MIT). Everything is served from this origin; nothing leaves the browser.
 *
 * It runs after the browser's own noise suppression, which stays on. Measured in Chrome on a hissing microphone (docs/call-audio.md):
 * the browser's alone leaves a hiss floor (DNSMOS BAK 3.92); RNNoise after it removes the rest (BAK 4.18, P.808 3.82). RNNoise in its place,
 * with the browser's off, kept slightly more of the voice (SIG 3.46 against 3.39) but let more noise through (P.808 3.49), so the two
 * are stacked; that also keeps the capture the same whether this one runs or not.
 */
import workletUrl from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import wasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import simdWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";

/** RNNoise works on 10 ms frames at 48 kHz and on nothing else. */
export const DENOISER_SAMPLE_RATE = 48_000;

/** A built suppressor: an AudioNode with one input and one output. `destroy` frees its WebAssembly state. */
export interface Denoiser {
  readonly node: AudioNode;
  destroy(): void;
}

/** True where the suppressor can run at all (AudioWorklet and WebAssembly); loading it can still fail. */
export function denoiserSupported(): boolean {
  return typeof AudioWorkletNode === "function" && typeof WebAssembly === "object";
}

/** The WebAssembly binary, fetched once per page (the SIMD build where the browser has SIMD); forgotten after a failed fetch. */
let binary: Promise<ArrayBuffer> | null = null;

/** A load that takes longer is a failed one: the microphone is not published until the sound stage is built, so it must not wait long. */
export const DENOISER_LOAD_MS = 3000;

/**
 * Builds the suppressor in `context`. Null when it cannot run here (no AudioWorklet or WebAssembly, a context that is not at 48 kHz, a
 * failed or stalled load): the caller then sends the microphone without it, never silence.
 */
export async function createDenoiser(context: AudioContext, loadMs: number = DENOISER_LOAD_MS): Promise<Denoiser | null> {
  if (!denoiserSupported() || context.sampleRate !== DENOISER_SAMPLE_RATE) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), loadMs);
  });
  const load = async (): Promise<ArrayBuffer> => {
    await context.audioWorklet.addModule(workletUrl);
    binary ??= loadRnnoiseBinary();
    return binary;
  };
  try {
    const wasmBinary = await Promise.race([load(), stalled]);
    if (wasmBinary === null) {
      binary = null; // a stalled fetch is not kept for the next try
      return null;
    }
    const { RnnoiseWorkletNode } = await import("@sapphi-red/web-noise-suppressor");
    const node = new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary });
    return { node, destroy: () => node.destroy() };
  } catch {
    binary = null;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadRnnoiseBinary(): Promise<ArrayBuffer> {
  // Loaded on demand: the library defines its AudioWorkletNode classes when it is evaluated, which only a browser can do.
  const { loadRnnoise } = await import("@sapphi-red/web-noise-suppressor");
  return loadRnnoise({ url: wasmUrl, simdUrl: simdWasmUrl });
}

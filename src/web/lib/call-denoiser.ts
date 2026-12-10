/**
 * The noise suppressor of the microphone the conversation sends (S-1218): RNNoise, a small recurrent network trained on speech and noise
 * (xiph/rnnoise, BSD-3-Clause), compiled to WebAssembly (shiguredo/rnnoise-wasm, Apache-2.0) and run in an AudioWorklet by
 * `@sapphi-red/web-noise-suppressor` (MIT). Everything is served from this origin; nothing leaves the browser.
 *
 * Measured on a hissing microphone (docs/call-audio.md): the browser's own noise suppression lowers the hiss but also dulls the voice
 * (DNSMOS SIG 3.59 -> 3.29); RNNoise in its place removes more of the noise and less of the voice (SIG 3.42, BAK 4.12). The call's capture
 * therefore turns the browser's noise suppression off while this one runs, and keeps it on wherever this one cannot.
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

/**
 * Builds the suppressor in `context`. Null when it cannot run here (no AudioWorklet or WebAssembly, a context that is not at 48 kHz, a
 * failed load): the caller then sends the microphone without it, never silence.
 */
export async function createDenoiser(context: AudioContext): Promise<Denoiser | null> {
  if (!denoiserSupported() || context.sampleRate !== DENOISER_SAMPLE_RATE) return null;
  try {
    // Loaded on demand: the library defines its AudioWorkletNode classes when it is evaluated, which only a browser can do.
    const { loadRnnoise, RnnoiseWorkletNode } = await import("@sapphi-red/web-noise-suppressor");
    binary ??= loadRnnoise({ url: wasmUrl, simdUrl: simdWasmUrl });
    const wasmBinary = await binary;
    await context.audioWorklet.addModule(workletUrl);
    const node = new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary });
    return { node, destroy: () => node.destroy() };
  } catch {
    binary = null;
    return null;
  }
}

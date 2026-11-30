/**
 * Loudness of the editor preview mix (AU5). The preview is one file played by the browser, so a quiet session stays quiet at
 * 100 % element volume. The mix is measured once and lifted (or lowered) by a static gain toward `PREVIEW_TARGET_LUFS`; a limiter
 * after the gain keeps the peaks. Exports have their own two-pass normalisation and the conformed source files are never touched.
 */

/** Integrated loudness the preview mix aims for, LUFS. */
export const PREVIEW_TARGET_LUFS = -16;

/** The most the preview is lifted, dB: a very quiet mix gets a large lift, a noise floor does not get turned into a roar. */
export const PREVIEW_MAX_GAIN_DB = 30;

/** The most the preview is lowered, dB: a mix hotter than the target is only brought back, never crushed. */
export const PREVIEW_MIN_GAIN_DB = -12;

/** At or below this the measurement is silence (or the noise of an idle microphone) and the mix is left as it is. */
export const PREVIEW_SILENCE_LUFS = -70;

/** A gain smaller than this is not worth a second encode pass; the mix is already where it should be. */
export const PREVIEW_DEADBAND_DB = 0.5;

/**
 * The static gain in dB that brings a mix measured at `measuredLufs` to the target. 0 for silence and for a measurement that is not
 * a finite number (ffmpeg prints `-inf` for digital silence), 0 inside the dead band, otherwise clamped to the allowed range and
 * rounded to 0.1 dB.
 */
export function previewGainDb(measuredLufs: number, targetLufs: number = PREVIEW_TARGET_LUFS): number {
  if (!Number.isFinite(measuredLufs) || measuredLufs <= PREVIEW_SILENCE_LUFS) return 0;
  const wanted = targetLufs - measuredLufs;
  if (Math.abs(wanted) < PREVIEW_DEADBAND_DB) return 0;
  const clamped = Math.min(PREVIEW_MAX_GAIN_DB, Math.max(PREVIEW_MIN_GAIN_DB, wanted));
  return Math.round(clamped * 10) / 10;
}

/** The integrated loudness (`input_i`) from the JSON that ffmpeg's `loudnorm=print_format=json` writes to stderr; NaN when there is none. */
export function parseMeasuredLufs(stderr: string): number {
  const json = /\{[^{}]*"input_i"[^{}]*\}/.exec(stderr)?.[0];
  if (!json) return Number.NaN;
  try {
    return Number((JSON.parse(json) as { input_i?: unknown }).input_i);
  } catch {
    return Number.NaN;
  }
}

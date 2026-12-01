// Sync events for the studio pass (S-0866): a flash over the camera picture and a click in the microphone sound, at the same instants of a looped
// clip. These functions find them again in an export, so that the offset of picture against sound can be read to a frame or better. Pure: the
// ffmpeg side (making the clips, decoding an export) is in sync-media.ts.

/** Length of the loop that the camera clip and the microphone clip repeat; the flash and the click sit at `EVENT_AT_SEC` of every loop. */
export const LOOP_SEC = 6;
export const EVENT_AT_SEC = 1;
/** The flash lasts this long on the camera; the click lasts `CLICK_SEC`. */
export const FLASH_SEC = 0.15;
export const CLICK_SEC = 0.04;

/**
 * Times (seconds) at which a flash starts: the first frame of a pulse in the mean brightness of the picture, a rise that falls back within `FLASH_SEC` plus a
 * little. `times` and `yavg` are per frame. A rise that stays (the studio picture taking over from the camera, the first picture after black) is no flash.
 */
export function flashOnsets(times: readonly number[], yavg: readonly number[]): number[] {
  const pulses: { at: number; height: number }[] = [];
  for (let i = 1; i < yavg.length; i += 1) {
    const rise = (yavg[i] ?? 0) - (yavg[i - 1] ?? 0);
    if (rise < 3) continue;
    const at = times[i] ?? NaN;
    let after = Infinity;
    for (let j = i + 1; j < yavg.length && (times[j] ?? 0) - at <= FLASH_SEC + 0.25; j += 1) after = Math.min(after, yavg[j] ?? Infinity);
    if ((yavg[i] ?? 0) - after >= rise * 0.6) pulses.push({ at, height: rise });
  }
  const onsets: number[] = [];
  for (const pulse of pulses) if (onsets.length === 0 || pulse.at - onsets[onsets.length - 1]! > 0.5) onsets.push(pulse.at);
  return onsets;
}

/** Times (seconds) at which a click starts in mono samples: the first 2 ms window whose RMS is far above the sound before it and near the loudest click. */
export function clickOnsets(samples: Float32Array, sampleRate: number): number[] {
  const window = Math.max(1, Math.round(sampleRate * 0.002));
  const rms: number[] = [];
  for (let start = 0; start + window <= samples.length; start += window) {
    let sum = 0;
    for (let i = start; i < start + window; i += 1) sum += samples[i]! * samples[i]!;
    rms.push(Math.sqrt(sum / window));
  }
  const loudest = Math.max(0, ...rms);
  if (loudest <= 0) return [];
  const onsets: number[] = [];
  const before = 100; // 200 ms of earlier windows
  for (let i = before; i < rms.length; i += 1) {
    if (rms[i]! < loudest * 0.5) continue;
    let base = 0;
    for (let k = i - before; k < i - 5; k += 1) base = Math.max(base, rms[k]!);
    if (rms[i]! < base * 1.6) continue;
    const at = (i * window) / sampleRate;
    if (onsets.length === 0 || at - onsets[onsets.length - 1]! > 0.5) onsets.push(at);
  }
  return onsets;
}

export interface SyncOffset {
  /** When the flash starts and when the click starts in the file, seconds. */
  flashSec: number;
  clickSec: number;
  /** Picture minus sound, ms: positive means the picture comes after the sound that belongs to it. */
  offsetMs: number;
}

/** Pairs every flash with the nearest click (they are at most a loop apart) and gives the offset of the picture against the sound. */
export function pairEvents(flashes: readonly number[], clicks: readonly number[]): SyncOffset[] {
  const pairs: SyncOffset[] = [];
  for (const flashSec of flashes) {
    let best: number | null = null;
    for (const click of clicks) if (best === null || Math.abs(click - flashSec) < Math.abs(best - flashSec)) best = click;
    if (best === null || Math.abs(best - flashSec) > LOOP_SEC / 2) continue;
    pairs.push({ flashSec, clickSec: best, offsetMs: (flashSec - best) * 1000 });
  }
  return pairs;
}

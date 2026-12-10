/** What this person set for the conversation's sound, kept in the browser between sessions. Pure apart from the storage it is given. */
import { clampPercent, MIC_GAIN_DEFAULT_PERCENT, MIC_GAIN_MAX_PERCENT, MIC_GAIN_MIN_PERCENT } from "./call-audio-graph.js";

export const VOLUME_MIN_PERCENT = 0;
export const VOLUME_DEFAULT_PERCENT = 100;
/** +9.5 dB: a quiet sender can be lifted on this side too (Web Audio mixing is what allows more than 100 %). */
export const VOLUME_MAX_PERCENT = 300;

export interface CallAudioPrefs {
  /** Gain of the microphone this person sends. */
  micGainPercent: number;
  /** The noise suppressor on the microphone this person sends (on unless they turned it off). */
  noiseSuppression: boolean;
  /** Everything heard in the conversation. */
  masterVolumePercent: number;
  /** Per remote participant, by display name in lower case (the identity changes with every session, the name is what a person knows). */
  volumes: Record<string, number>;
}

/** The part of `Storage` that is used; null storage (blocked by the browser) keeps the defaults for this page only. */
export interface PrefsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const CALL_AUDIO_PREFS_KEY = "syncrecord.callAudio.v1";

/**
 * Saved beside the mic gain: the gain was set while the call sent the processed microphone (auto gain on). Before S-1218 a guest with
 * headphones sent the raw microphone, quiet and unlifted, and raised this gain to make up for it; on top of the auto gain such a boost
 * only drives the voice into the limiter and lifts the noise, so a gain saved without the mark is dropped once.
 */
const MIC_GAIN_MARK = "micGainProcessed";

export const defaultPrefs = (): CallAudioPrefs => ({
  micGainPercent: MIC_GAIN_DEFAULT_PERCENT,
  noiseSuppression: true,
  masterVolumePercent: VOLUME_DEFAULT_PERCENT,
  volumes: {},
});

export const clampVolumePercent = (value: number): number => clampPercent(value, VOLUME_MIN_PERCENT, VOLUME_MAX_PERCENT, VOLUME_DEFAULT_PERCENT);

/** The key of a participant in `volumes`. */
export const volumeKey = (name: string): string => name.trim().toLowerCase();

/** What the master slider and a participant's slider multiply to: the volume LiveKit's `setVolume` takes (1 is unchanged, 3 is 300 %). */
export function effectiveVolume(prefs: Pick<CallAudioPrefs, "masterVolumePercent" | "volumes">, name: string): number {
  const own = prefs.volumes[volumeKey(name)] ?? VOLUME_DEFAULT_PERCENT;
  return (prefs.masterVolumePercent / 100) * (own / 100);
}

/** Reads what was saved; anything missing, unreadable or out of range falls back to its default, one field at a time. */
export function loadPrefs(storage: PrefsStorage | null): CallAudioPrefs {
  const prefs = defaultPrefs();
  let parsed: unknown;
  try {
    parsed = JSON.parse(storage?.getItem(CALL_AUDIO_PREFS_KEY) ?? "null");
  } catch {
    return prefs;
  }
  if (typeof parsed !== "object" || parsed === null) return prefs;
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.micGainPercent === "number" && raw[MIC_GAIN_MARK] === true) {
    prefs.micGainPercent = clampPercent(raw.micGainPercent, MIC_GAIN_MIN_PERCENT, MIC_GAIN_MAX_PERCENT, MIC_GAIN_DEFAULT_PERCENT);
  }
  if (typeof raw.noiseSuppression === "boolean") prefs.noiseSuppression = raw.noiseSuppression;
  if (typeof raw.masterVolumePercent === "number") prefs.masterVolumePercent = clampVolumePercent(raw.masterVolumePercent);
  if (typeof raw.volumes === "object" && raw.volumes !== null) {
    for (const [key, value] of Object.entries(raw.volumes)) {
      if (typeof value === "number" && Number.isFinite(value)) prefs.volumes[key] = clampVolumePercent(value);
    }
  }
  return prefs;
}

/** Saves the prefs; a full or blocked storage is not an error for the conversation. */
export function savePrefs(storage: PrefsStorage | null, prefs: CallAudioPrefs): void {
  try {
    storage?.setItem(CALL_AUDIO_PREFS_KEY, JSON.stringify({ ...prefs, [MIC_GAIN_MARK]: true }));
  } catch {
    // the settings last for this page only
  }
}

/** The browser's `localStorage`, or null where it is blocked (reading the property can throw). */
export function browserStorage(): PrefsStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Upload vs call bandwidth (ADR 0001, D10). Pure: the room feeds the current
 * conditions, the uploader asks for the mode. Data is safe in OPFS in every mode.
 */

/** `full`: as fast as possible. `trickle`: paced to TRICKLE_BYTES_PER_SECOND. `paused`: nothing is sent. */
export type UploadMode = "full" | "trickle" | "paused";

/** LiveKit connection quality as the room sees it. */
export type CallQuality = "excellent" | "good" | "poor" | "lost" | "unknown";

/** Everything the mode depends on. */
export interface UploadConditions {
  /** A take is running (a recording of this participant is live). */
  takeRunning: boolean;
  /** The call is connected. */
  callConnected: boolean;
  quality: CallQuality;
  /** `navigator.connection.saveData`. */
  saveData: boolean;
}

/** Average upload rate while a take and a call share the uplink. */
export const TRICKLE_BYTES_PER_SECOND = 96 * 1024;

/**
 * The upload mode for the given conditions. Not recording or not in a call
 * always wins (full); otherwise poor/lost quality or save-data pauses; else trickle.
 */
export function uploadMode(c: UploadConditions): UploadMode {
  if (!c.takeRunning || !c.callConnected) return "full";
  if (c.quality === "poor" || c.quality === "lost" || c.saveData) return "paused";
  return "trickle";
}

/**
 * Time still to wait after a batch so that `batchBytes` over (batch time + wait)
 * stays at or below TRICKLE_BYTES_PER_SECOND. Never negative.
 */
export function trickleDelayMs(batchBytes: number, elapsedMs: number): number {
  if (!(batchBytes > 0)) return 0;
  const needed = Math.ceil((batchBytes / TRICKLE_BYTES_PER_SECOND) * 1000);
  return Math.max(0, needed - Math.max(0, elapsedMs));
}

/** Maps LiveKit ConnectionQuality strings; anything else is `unknown`. */
export function normalizeQuality(value: string | undefined): CallQuality {
  return value === "excellent" || value === "good" || value === "poor" || value === "lost" ? value : "unknown";
}

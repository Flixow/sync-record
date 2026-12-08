/**
 * Upload vs call bandwidth (ADR 0001, D10). Pure: the room feeds the current
 * conditions, the uploader asks for the mode and for the budget. Data is safe in OPFS in every mode.
 */

/** `full`: as fast as possible. `trickle`: all tracks together paced to the `UploadBudget`. `paused`: nothing is sent. */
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
  /**
   * The browser storage refuses writes (chunks wait in memory) or is about to: only the upload frees room, so it outranks the call.
   * Absent means false.
   */
  storageTight?: boolean;
}

/**
 * The trickle budget: bytes per second for all recordings of this participant together (one budget, not one per track: three tracks
 * paced at 96 KiB/s each sent 4 MiB bursts every 43 s each, S-1160). It starts at `TRICKLE_START` (what one track had before), grows
 * by `TRICKLE_STEP` with every sample that shows a free uplink up to `TRICKLE_MAX` (1.5 Mbit/s, under what a camera and a screen
 * record, so a long take still leaves a backlog for after it rather than competing with the call), and halves down to `TRICKLE_MIN`
 * with every sample that shows the call held back: its video limited by the bandwidth estimate, or the round trip time `RTT_RISE_MS`
 * above the lowest of the last `RTT_WINDOW` samples (queueing on the uplink). What the budget leaves behind uploads at full speed
 * after the take.
 */
export const TRICKLE_START = 96 * 1024;
export const TRICKLE_MIN = 32 * 1024;
export const TRICKLE_MAX = 192 * 1024;
export const TRICKLE_STEP = 16 * 1024;
export const RTT_RISE_MS = 100;
export const RTT_WINDOW = 30;
/** How often the room reads the uplink while trickling (ms): `RTT_WINDOW` samples are a minute. */
export const UPLINK_SAMPLE_MS = 2000;

/** The state of the uplink as the call's own sender sees it (call.ts `uplinkSample`). */
export interface UplinkSample {
  /** A video sender of this participant is held back by the bandwidth estimate (`qualityLimitationReason` = "bandwidth"). */
  bandwidthLimited: boolean;
  /** Round trip time of the connection to the media server, ms; null when the browser has no measurement yet. */
  rttMs: number | null;
}

/** The shared trickle budget: additive increase while the uplink is free, multiplicative decrease when the call is held back. */
export class UploadBudget {
  bytesPerSecond = TRICKLE_START;
  private readonly rtts: number[] = [];

  /** Takes one sample of the uplink; true when the budget changed. */
  update(sample: UplinkSample): boolean {
    const congested = this.rttRose(sample.rttMs) || sample.bandwidthLimited;
    const next = congested ? Math.max(TRICKLE_MIN, Math.floor(this.bytesPerSecond / 2)) : Math.min(TRICKLE_MAX, this.bytesPerSecond + TRICKLE_STEP);
    const changed = next !== this.bytesPerSecond;
    this.bytesPerSecond = next;
    return changed;
  }

  private rttRose(rttMs: number | null): boolean {
    if (rttMs === null) return false;
    this.rtts.push(rttMs);
    if (this.rtts.length > RTT_WINDOW) this.rtts.shift();
    return rttMs > Math.min(...this.rtts) + RTT_RISE_MS;
  }
}

/**
 * The upload mode for the given conditions. Not recording, not in a call or a
 * tight browser storage always wins (full); otherwise poor/lost quality or
 * save-data pauses; else trickle.
 */
export function uploadMode(c: UploadConditions): UploadMode {
  if (!c.takeRunning || !c.callConnected || c.storageTight === true) return "full";
  if (c.quality === "poor" || c.quality === "lost" || c.saveData) return "paused";
  return "trickle";
}

/** Maps LiveKit ConnectionQuality strings; anything else is `unknown`. */
export function normalizeQuality(value: string | undefined): CallQuality {
  return value === "excellent" || value === "good" || value === "poor" || value === "lost" ? value : "unknown";
}

// Keeping the microphone recorded (S-0866). When the recorded microphone track ends during a take (unplugged, driver reset, permission
// revoked) or is muted by the system for good, the client opens the microphone again and records it as a new segment of the same take.
// Pure rules and one small async routine, so the room and the tests agree; the room owns the recorders.

import type { CaptureTrigger } from "../../shared/protocol.js";

/** Attempts to bring the microphone back after one loss (and after losses that follow each other within `STABLE_SEGMENT_MS`). */
export const MAX_ATTEMPTS = 3;
/** Wait before attempt 1, 2, 3 (ms): the driver of a device that was just reset needs a moment, and a plug that was just pulled may be put back. */
export const RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 5_000];
/** A track muted by the system this long (ms) without coming back counts as lost. A short mute (a driver hiccup, a switch of the default device) is not. */
export const MUTE_GRACE_MS = 4_000;
/** A segment that records this long (ms) before the next loss earns a fresh set of attempts: a device that flaps every few seconds does not retry forever. */
export const STABLE_SEGMENT_MS = 30_000;

/** What failed, by the name of the error: the permission is gone for good (`denied`), or the device is not there (`missing`), or it is busy or broken (`other`). */
export type OpenFailure = "denied" | "missing" | "other";

export function classifyOpenError(error: unknown): { kind: OpenFailure; name: string } {
  const name = error instanceof Error ? error.name : "Error";
  if (name === "NotAllowedError" || name === "SecurityError") return { kind: "denied", name };
  if (name === "NotFoundError" || name === "OverconstrainedError") return { kind: "missing", name };
  return { kind: "other", name };
}

export interface AttemptReport {
  /** 1-based within this loss. */
  attempt: number;
  device: "same" | "default" | "chosen";
  result: "ok" | "failed" | "gaveUp";
  error?: string;
}

export interface ReacquireDeps {
  /** Opens the microphone (`deviceId` undefined: the browser's default) and starts recording it as a new segment. Throws when it cannot. */
  acquire: (deviceId?: string) => Promise<void>;
  /** Ids of the microphones plugged in now. An id that is not listed counts as absent. */
  micIds: () => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  /** False once the attempts no longer make sense (the take ended, the participant left or stopped, or audio records again). Checked after every wait. */
  wanted: () => boolean;
  report: (attempt: AttemptReport) => void;
}

export type ReacquireResult = { outcome: "ok"; device: "same" | "default" | "chosen" } | { outcome: "gaveUp" } | { outcome: "aborted" };

/**
 * Records the microphone again: the device the track came from when it is still plugged in, else the browser's default one. At most `budget`
 * attempts, each after its delay; `firstAttempt` is the number of the first one. A revoked permission ends it at once: no further attempt can
 * succeed. `chosenId` is a microphone the participant picked: one attempt, no delay, nothing else is tried.
 */
/** Thrown by an acquire step that found the take over (or the participant gone) after the device opened: not a failure of the device, nothing to count or report. */
export class MicNotWanted extends Error {}

export async function reacquireMic(
  deps: ReacquireDeps,
  options: { preferredId: string | undefined; chosenId?: string; budget: number; firstAttempt: number },
): Promise<ReacquireResult> {
  if (options.chosenId !== undefined) {
    try {
      await deps.acquire(options.chosenId || undefined);
      deps.report({ attempt: options.firstAttempt, device: "chosen", result: "ok" });
      return { outcome: "ok", device: "chosen" };
    } catch (error) {
      if (error instanceof MicNotWanted) return { outcome: "aborted" };
      deps.report({ attempt: options.firstAttempt, device: "chosen", result: "gaveUp", error: classifyOpenError(error).name });
      return { outcome: "gaveUp" };
    }
  }
  for (let index = 0; index < options.budget; index += 1) {
    const attempt = options.firstAttempt + index;
    await deps.sleep(RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] ?? 0);
    if (!deps.wanted()) return { outcome: "aborted" };
    const preferred = options.preferredId ?? "";
    const present = preferred !== "" && (await deps.micIds().catch(() => [] as string[])).includes(preferred);
    let device: "same" | "default" = present ? "same" : "default";
    let failure: { kind: OpenFailure; name: string };
    try {
      await deps.acquire(present ? preferred : undefined);
      deps.report({ attempt, device, result: "ok" });
      return { outcome: "ok", device };
    } catch (error) {
      if (error instanceof MicNotWanted) return { outcome: "aborted" };
      failure = classifyOpenError(error);
    }
    // the device vanished between the check and the open: the default one is what is left
    if (device === "same" && failure.kind === "missing") {
      device = "default";
      try {
        await deps.acquire(undefined);
        deps.report({ attempt, device, result: "ok" });
        return { outcome: "ok", device };
      } catch (error) {
        if (error instanceof MicNotWanted) return { outcome: "aborted" };
        failure = classifyOpenError(error);
      }
    }
    const last = index === options.budget - 1 || failure.kind === "denied";
    deps.report({ attempt, device, result: last ? "gaveUp" : "failed", error: failure.name });
    if (failure.kind === "denied") return { outcome: "gaveUp" };
  }
  return { outcome: "gaveUp" };
}

/**
 * Counts the attempts spent on the current run of losses. A new loss after a segment that recorded for `STABLE_SEGMENT_MS` starts a fresh
 * set; one that follows a short segment continues the old one, so a flapping device ends in "gave up" instead of recording a segment every few seconds.
 */
export class RetryBudget {
  private spent = 0;
  private lastSegmentStartMs: number | null = null;

  /** A recovered segment started at `nowMs`. */
  segmentStarted(nowMs: number): void {
    this.lastSegmentStartMs = nowMs;
  }

  /** Attempts left for a loss at `nowMs`. */
  remaining(nowMs: number): number {
    if (this.lastSegmentStartMs !== null && nowMs - this.lastSegmentStartMs >= STABLE_SEGMENT_MS) this.reset();
    return Math.max(0, MAX_ATTEMPTS - this.spent);
  }

  /** Attempts already spent in this run (the number the next attempt continues from, minus one). */
  get used(): number {
    return this.spent;
  }

  spend(count = 1): void {
    this.spent += count;
  }

  reset(): void {
    this.spent = 0;
    this.lastSegmentStartMs = null;
  }
}

/**
 * Watches one track for a lasting mute. `mute` starts the grace period, `unmute` cancels it; when it runs out `onLost` fires once.
 * The timers are injected so a test drives them.
 */
export class MuteGrace {
  private timer: unknown = null;
  constructor(
    private readonly timers: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void },
    private readonly onLost: () => void,
    private readonly graceMs = MUTE_GRACE_MS,
  ) {}

  mute(): void {
    if (this.timer !== null) return;
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.onLost();
    }, this.graceMs);
  }

  unmute(): void {
    this.cancel();
  }

  cancel(): void {
    if (this.timer === null) return;
    this.timers.clear(this.timer);
    this.timer = null;
  }
}

/** What the participant sees about their own microphone while it is being brought back or has been given up on. */
export interface MicLoss {
  trigger: CaptureTrigger;
  state: "retrying" | "failed";
  /** The attempt in progress (retrying) or the number of attempts made (failed). */
  attempt: number;
}

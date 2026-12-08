import type { SessionApi } from "./api.js";
import { ApiError, sha256Hex } from "./api.js";
import type { LocalRecording } from "./opfs.js";
import { TRICKLE_START, type UploadMode } from "./upload-policy.js";

/** Bytes per upload request at full speed (after the take, or without a call): the round trip of a request is a small part of it. */
export const FULL_REQUEST_BYTES = 1024 * 1024;
/**
 * Bytes per upload request while the call shares the uplink: each request still goes out at line rate, so it is kept a short burst
 * (0.1 s of a 20 Mbit/s uplink, where a 4 MiB one held the call's packets behind it for 1.7 s), and the budget spaces them evenly.
 */
export const TRICKLE_REQUEST_BYTES = 256 * 1024;

/** `paused`: the upload policy holds the data back (poor call quality or save-data); nothing is wrong. */
export type UploadPhase = "waiting" | "uploading" | "paused" | "retrying" | "done" | "stopped";

export interface UploadStatus {
  phase: UploadPhase;
  uploaded: number;
  error: string | null;
}

/** Time source of the uploader; injected by tests. */
export interface UploaderClock {
  /** Monotonic milliseconds. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface UploaderOptions {
  /** Current upload mode (see upload-policy). Default: always `full`. Call `refreshPolicy` when its inputs change. */
  mode?: () => UploadMode;
  /** Bytes per second all recordings together may send in `trickle` mode (upload-policy `UploadBudget`). Default `TRICKLE_START`. Call `refreshPolicy` when it changes. */
  budget?: () => number;
  clock?: UploaderClock;
}

const realClock: UploaderClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Server answers after which retrying cannot succeed; the local copy stays. */
const TERMINAL_CODES: readonly string[] = ["track_finalized", "session_ended", "removed", "not_admitted"];

/**
 * Background upload of local recordings, with resume.
 *
 * Chunks are not standalone, so the protocol is an append-only byte stream per
 * track: ask the collector how many bytes it holds, send the next bytes from
 * exactly there, in order. After a crash or reconnect the same loop starts from
 * the collector's answer, and a recovered recording from OPFS follows the same path.
 *
 * Pacing (ADR D10): in `trickle` mode all recordings share one budget (bytes per
 * second, from the room). A request is sent when it gets its turn: the budget's
 * tokens fill at that rate up to one request, and the requests of all tracks take
 * them in order, so small requests go out evenly spaced instead of in bursts.
 * In `paused` mode no request starts. Declare, trackState and finalize are small
 * and never gated.
 */
export class Uploader {
  private readonly status = new Map<string, UploadStatus>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly cancelled = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly wakers = new Set<() => void>();
  private readonly mode: () => UploadMode;
  private readonly budget: () => number;
  private readonly clock: UploaderClock;
  /**
   * Trickle tokens, bytes: they fill at the budget rate up to one request. A request goes once they cover it (or a whole request, when
   * it is bigger: one read at full speed before the mode changed) and takes its size, so a bigger one leaves a debt the next ones wait off.
   */
  private tokens = TRICKLE_REQUEST_BYTES;
  private tokensAtMs: number | null = null;
  /** The requests waiting for the budget, in the order they asked. */
  private turns: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: SessionApi,
    options: UploaderOptions = {},
  ) {
    this.mode = options.mode ?? (() => "full");
    this.budget = options.budget ?? (() => TRICKLE_START);
    this.clock = options.clock ?? realClock;
    window.addEventListener("online", () => this.notify());
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  statusOf(recording: LocalRecording): UploadStatus {
    return this.status.get(recording.meta.recordingId) ?? { phase: recording.meta.complete ? "done" : "waiting", uploaded: 0, error: null };
  }

  /** Starts (or keeps) the upload loop of a recording. A recording the collector already holds whole only leaves the device. */
  add(recording: LocalRecording): void {
    const id = recording.meta.recordingId;
    if (recording.meta.complete) {
      this.set(id, { phase: "done", uploaded: recording.totalBytes, error: null });
      void recording.release(recording.totalBytes);
      return;
    }
    if (this.running.has(id)) return;
    this.cancelled.delete(id);
    const loop = this.drive(recording).finally(() => this.running.delete(id));
    this.running.set(id, loop);
  }

  cancel(recording: LocalRecording): void {
    this.cancelled.add(recording.meta.recordingId);
    this.refreshPolicy();
  }

  /** Re-reads the upload mode: wakes every loop that waits for the policy (pause or pacing). */
  refreshPolicy(): void {
    for (const wake of [...this.wakers]) wake();
  }

  /** True while any upload is still in progress. */
  busy(): boolean {
    return this.running.size > 0;
  }

  private set(id: string, status: UploadStatus): void {
    this.status.set(id, status);
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /** Resolves on refreshPolicy(), on `online`, or after `timeoutMs` when given. */
  private waitForWake(timeoutMs?: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        this.wakers.delete(finish);
        window.removeEventListener("online", finish);
        resolve();
      };
      this.wakers.add(finish);
      window.addEventListener("online", finish);
      if (timeoutMs !== undefined) void this.clock.sleep(timeoutMs).then(finish);
    });
  }

  /** Holds back while the policy says `paused`. Touches neither backoff nor the retry state. Returns false when cancelled. */
  private async passGate(id: string, uploaded: number): Promise<boolean> {
    while (!this.cancelled.has(id) && this.mode() === "paused") {
      this.set(id, { phase: "paused", uploaded, error: null });
      await this.waitForWake();
    }
    return !this.cancelled.has(id);
  }

  /** In `trickle` mode: waits for the turn of a request of `bytes` in the shared budget. Ends early on another mode or a cancel; the caller looks again. */
  private budgetTurn(id: string, bytes: number): Promise<void> {
    const turn = this.turns.then(() => this.spend(id, bytes));
    this.turns = turn.catch(() => undefined);
    return turn;
  }

  private async spend(id: string, bytes: number): Promise<void> {
    while (!this.cancelled.has(id) && this.mode() === "trickle") {
      const now = this.clock.now();
      const rate = Math.max(1, this.budget());
      this.tokens = Math.min(TRICKLE_REQUEST_BYTES, this.tokens + ((now - (this.tokensAtMs ?? now)) * rate) / 1000);
      this.tokensAtMs = now;
      const needed = Math.min(bytes, TRICKLE_REQUEST_BYTES) - this.tokens;
      if (needed <= 0) {
        this.tokens -= bytes;
        return;
      }
      // woken early by refreshPolicy (a new budget or mode) or `online`, it counts again
      await this.waitForWake(Math.ceil((needed / rate) * 1000));
    }
  }

  private async drive(recording: LocalRecording): Promise<void> {
    const { meta } = recording;
    const id = meta.recordingId;
    let uploaded = this.status.get(id)?.uploaded ?? 0;
    let backoff = 1000;

    while (!this.cancelled.has(id)) {
      try {
        if (!meta.declared) {
          await this.api.declare({
            trackId: meta.trackId,
            kind: meta.kind,
            mime: meta.mime,
            settings: meta.settings,
            startClientMs: meta.startClientMs,
            startCallClientMs: meta.startCallClientMs,
            offsetMs: meta.offsetMs,
            rttMs: meta.rttMs,
            clockSamples: meta.declareSamples,
            ...(meta.startedBy ? { startedBy: meta.startedBy } : {}),
            ...(meta.take === undefined ? {} : { take: meta.take }),
            ...(meta.studio === undefined ? {} : { studio: meta.studio }),
          });
          meta.declared = true;
          await recording.saveMeta();
        }
        // The collector is the source of truth for how much it already holds; what it holds leaves the device.
        uploaded = (await this.api.trackState(meta.trackId)).received;
        await recording.release(uploaded);
        for (;;) {
          if (this.cancelled.has(id)) return;
          if (uploaded < recording.totalBytes) {
            if (!(await this.passGate(id, uploaded))) {
              this.set(id, { phase: "stopped", uploaded, error: null });
              return;
            }
            this.set(id, { phase: "uploading", uploaded, error: null });
            const blob = await recording.read(uploaded, this.mode() === "full" ? FULL_REQUEST_BYTES : TRICKLE_REQUEST_BYTES);
            const body = await blob.arrayBuffer();
            const digest = await sha256Hex(body);
            await this.budgetTurn(id, body.byteLength);
            // paused while it waited for its turn: back to the gate (and a cancel ends the loop at the top)
            if (this.cancelled.has(id) || this.mode() === "paused") continue;
            try {
              uploaded = (await this.api.upload(meta.trackId, uploaded, body, digest)).received;
            } catch (error) {
              if (error instanceof ApiError && error.code === "offset_gap") {
                uploaded = Number(error.body.received);
                continue;
              }
              throw error;
            }
            backoff = 1000;
            // Confirmed by the collector (stored, checksum verified): those chunks leave the browser storage now.
            await recording.release(uploaded);
            this.set(id, { phase: "uploading", uploaded, error: null });
            continue;
          }
          if (meta.state === "stopped") {
            await recording.flush();
            if (uploaded < recording.totalBytes) continue;
            // More on the collector than this device counts: the device removed confirmed chunks and lost their count with a killed tab.
            const totalBytes = Math.max(uploaded, recording.totalBytes);
            await this.api.finalize(meta.trackId, {
              totalBytes,
              chunkCount: recording.chunkCount,
              endClientMs: meta.endClientMs,
              ...(meta.lastSampleClientMs === undefined ? {} : { lastSampleClientMs: meta.lastSampleClientMs }),
              endReason: meta.endReason ?? "stopped",
              clockSamples: meta.clockSamples,
              markers: meta.markers,
            });
            meta.complete = true;
            await recording.saveMeta();
            await recording.release(totalBytes);
            this.set(id, { phase: "done", uploaded, error: null });
            return;
          }
          this.set(id, { phase: "waiting", uploaded, error: null });
          await recording.nextChange();
        }
      } catch (error) {
        if (this.cancelled.has(id)) return;
        if (error instanceof ApiError && TERMINAL_CODES.includes(error.code)) {
          // The host already closed this track or the session, or this participant was removed or never admitted:
          // retrying cannot succeed. The local copy stays.
          this.set(id, { phase: "stopped", uploaded, error: error.code });
          return;
        }
        const message = error instanceof Error ? error.message : "upload failed";
        this.set(id, { phase: "retrying", uploaded, error: message });
        await Promise.race([this.clock.sleep(backoff), new Promise<void>((resolve) => window.addEventListener("online", () => resolve(), { once: true }))]);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
    this.set(id, { phase: "stopped", uploaded, error: null });
  }
}

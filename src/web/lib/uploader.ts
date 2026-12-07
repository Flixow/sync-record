import type { SessionApi } from "./api.js";
import { ApiError, sha256Hex } from "./api.js";
import type { LocalRecording } from "./opfs.js";
import { trickleDelayMs, type UploadMode } from "./upload-policy.js";

/** Bytes per upload request: large enough to be efficient, small enough to retry cheaply. */
export const BATCH_BYTES = 4 * 1024 * 1024;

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
 * Pacing (ADR D10): in `trickle` mode every batch is followed by a wait that keeps
 * the average at TRICKLE_BYTES_PER_SECOND; in `paused` mode no batch starts.
 * Declare, trackState and finalize are small and never gated.
 */
export class Uploader {
  private readonly status = new Map<string, UploadStatus>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly cancelled = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly wakers = new Set<() => void>();
  private readonly mode: () => UploadMode;
  private readonly clock: UploaderClock;

  constructor(
    private readonly api: SessionApi,
    options: UploaderOptions = {},
  ) {
    this.mode = options.mode ?? (() => "full");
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

  /**
   * After a batch in `trickle` mode: waits until the batch, from its start, cost
   * `bytes / TRICKLE_BYTES_PER_SECOND`. Ends early on `full`; `paused` is left to the gate of the next batch.
   */
  private async pace(id: string, bytes: number, startedAt: number): Promise<void> {
    while (!this.cancelled.has(id) && this.mode() === "trickle") {
      const remaining = trickleDelayMs(bytes, this.clock.now() - startedAt);
      if (remaining <= 0) return;
      await this.waitForWake(remaining);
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
            const startedAt = this.clock.now();
            const blob = await recording.read(uploaded, BATCH_BYTES);
            const body = await blob.arrayBuffer();
            try {
              uploaded = (await this.api.upload(meta.trackId, uploaded, body, await sha256Hex(body))).received;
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
            // A finished recording has nothing left to protect the call from: finalize straight away.
            const closing = meta.state === "stopped" && uploaded >= recording.totalBytes;
            if (!closing) {
              this.set(id, { phase: "uploading", uploaded, error: null });
              await this.pace(id, body.byteLength, startedAt);
            }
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

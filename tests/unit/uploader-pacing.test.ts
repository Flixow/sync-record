import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionApi } from "../../src/web/lib/api.js";
import { ApiError } from "../../src/web/lib/api.js";
import type * as apiModule from "../../src/web/lib/api.js";
import type { LocalRecording } from "../../src/web/lib/opfs.js";
import { FULL_REQUEST_BYTES, TRICKLE_REQUEST_BYTES, Uploader, type UploaderClock } from "../../src/web/lib/uploader.js";
import type { UploadMode } from "../../src/web/lib/upload-policy.js";

// Hashing request bodies is real work that has nothing to do with pacing; keep the fake time model purely microtask-driven.
vi.mock("../../src/web/lib/api.js", async (importOriginal) => ({ ...(await importOriginal<typeof apiModule>()), sha256Hex: async () => "hash" }));

/** The budget the room hands the uploader in these tests, and the spacing of two trickle requests at it: 256 KiB at 128 KiB/s. */
const BUDGET = 128 * 1024;
const GAP_MS = (TRICKLE_REQUEST_BYTES / BUDGET) * 1000;

/** Manual clock: sleep() registers a timer, advance() fires the due ones in order. */
class FakeClock implements UploaderClock {
  private current = 0;
  private timers: { at: number; ms: number; resolve: () => void }[] = [];
  readonly sleeps: number[] = [];

  now(): number {
    return this.current;
  }

  sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    return new Promise((resolve) => this.timers.push({ at: this.current + ms, ms, resolve }));
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      await settle();
      const due = this.timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.current = Math.max(this.current, due.at);
      due.resolve();
    }
    this.current = target;
    await settle();
  }
}

/** Lets the uploader run until it blocks (yields to the macrotask queue a few times so every pending promise chain finishes). */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A collector with one byte stream per track. */
class FakeApi {
  readonly calls: string[] = [];
  readonly uploads: { tid: string; offset: number; length: number; at: number }[] = [];
  readonly receivedBy = new Map<string, number>();
  declareError: Error | null = null;
  uploadErrors: Error[] = [];
  finalized: { totalBytes: number } | null = null;

  constructor(private readonly clock: FakeClock) {}

  /** What the collector holds of the track `t1`, the track of `setup`. */
  get received(): number {
    return this.receivedBy.get("t1") ?? 0;
  }

  set received(bytes: number) {
    this.receivedBy.set("t1", bytes);
  }

  declare = async (): Promise<{ received: number }> => {
    this.calls.push("declare");
    if (this.declareError) throw this.declareError;
    return { received: 0 };
  };

  trackState = async (tid: string): Promise<{ received: number }> => {
    this.calls.push("trackState");
    return { received: this.receivedBy.get(tid) ?? 0 };
  };

  upload = async (tid: string, offset: number, body: ArrayBuffer): Promise<{ received: number }> => {
    this.calls.push("upload");
    const error = this.uploadErrors.shift();
    if (error) throw error;
    const received = this.receivedBy.get(tid) ?? 0;
    if (offset !== received) throw new ApiError(409, "offset_gap", { received });
    this.uploads.push({ tid, offset, length: body.byteLength, at: this.clock.now() });
    this.receivedBy.set(tid, received + body.byteLength);
    return { received: received + body.byteLength };
  };

  finalize = async (tid: string, request: { totalBytes: number }): Promise<{ received: number }> => {
    this.calls.push("finalize");
    this.finalized = request;
    return { received: this.receivedBy.get(tid) ?? 0 };
  };

  count(name: string): number {
    return this.calls.filter((call) => call === name).length;
  }
}

class FakeRecording {
  readonly meta;
  private listeners: (() => void)[] = [];

  constructor(
    public totalBytes: number,
    trackId = "t1",
  ) {
    this.meta = {
      recordingId: `rec-${trackId}`,
      trackId,
      kind: "mic",
      mime: "audio/webm",
      settings: {},
      startClientMs: 0,
      startCallClientMs: 0,
      offsetMs: 0,
      rttMs: 0,
      declareSamples: [],
      state: "recording" as "recording" | "stopped",
      endClientMs: null as number | null,
      endReason: null,
      complete: false,
      declared: false,
      clockSamples: [],
      markers: [],
    };
  }

  get chunkCount(): number {
    return Math.ceil(this.totalBytes / 1000);
  }

  async read(offset: number, max: number): Promise<Blob> {
    return new Blob([new Uint8Array(Math.max(0, Math.min(max, this.totalBytes - offset)))]);
  }

  async flush(): Promise<void> {}
  async saveMeta(): Promise<boolean> {
    return true;
  }

  /** Every byte count the uploader released, in order. */
  readonly released: number[] = [];
  async release(confirmedBytes: number): Promise<void> {
    this.released.push(confirmedBytes);
  }

  nextChange(): Promise<void> {
    return new Promise((resolve) => this.listeners.push(resolve));
  }

  /** Recorder appended data. */
  append(bytes: number): void {
    this.totalBytes += bytes;
    this.changed();
  }

  /** Recorder ended. */
  stop(): void {
    this.meta.state = "stopped";
    this.meta.endClientMs = 1;
    this.changed();
  }

  private changed(): void {
    const waiting = this.listeners;
    this.listeners = [];
    for (const resolve of waiting) resolve();
  }
}

function setup(initialMode: UploadMode, totalBytes: number, stopped = true) {
  const clock = new FakeClock();
  const api = new FakeApi(clock);
  const recording = new FakeRecording(totalBytes);
  if (stopped) recording.meta.state = "stopped";
  const state = { mode: initialMode, budget: BUDGET };
  const uploader = new Uploader(api as unknown as SessionApi, { mode: () => state.mode, budget: () => state.budget, clock });
  const asRecording = recording as unknown as LocalRecording;
  return { clock, api, recording, state, uploader, asRecording, status: () => uploader.statusOf(asRecording) };
}

let win: EventTarget;

beforeEach(() => {
  win = new EventTarget();
  vi.stubGlobal("window", win);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("uploader without a policy", () => {
  it("uploads everything back to back in full-size requests and never sleeps", async () => {
    const clock = new FakeClock();
    const api = new FakeApi(clock);
    const recording = new FakeRecording(3 * FULL_REQUEST_BYTES + 5);
    recording.meta.state = "stopped";
    const uploader = new Uploader(api as unknown as SessionApi, { clock });
    uploader.add(recording as unknown as LocalRecording);
    await settle();
    expect(api.uploads.map((u) => u.length)).toEqual([FULL_REQUEST_BYTES, FULL_REQUEST_BYTES, FULL_REQUEST_BYTES, 5]);
    expect(api.finalized).toEqual(expect.objectContaining({ totalBytes: 3 * FULL_REQUEST_BYTES + 5 }));
    expect(clock.sleeps).toEqual([]);
    expect(uploader.statusOf(recording as unknown as LocalRecording).phase).toBe("done");
    expect(uploader.busy()).toBe(false);
  });
});

describe("freeing the browser storage", () => {
  it("releases exactly what the collector confirmed, request by request, and the whole track once it is finalized", async () => {
    const t = setup("full", 2 * FULL_REQUEST_BYTES + 5);
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.api.finalized).toEqual(expect.objectContaining({ totalBytes: 2 * FULL_REQUEST_BYTES + 5 }));
    expect(t.recording.released).toEqual([0, FULL_REQUEST_BYTES, 2 * FULL_REQUEST_BYTES, 2 * FULL_REQUEST_BYTES + 5, 2 * FULL_REQUEST_BYTES + 5]);
  });

  it("releases nothing the collector did not confirm while an upload fails", async () => {
    const t = setup("full", FULL_REQUEST_BYTES + 5, false);
    t.api.uploadErrors = [new Error("network down")];
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.status().phase).toBe("retrying");
    expect(t.recording.released).toEqual([0]);
  });

  it("releases nothing while a request waits for its turn in the budget", async () => {
    const t = setup("trickle", 2 * TRICKLE_REQUEST_BYTES, false);
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.api.count("upload")).toBe(1);
    expect(t.recording.released).toEqual([0, TRICKLE_REQUEST_BYTES]); // the second request was read and waits: none of it is released
  });

  it("finalizes with what the collector holds when the device lost count of chunks it had removed (a tab killed while the storage was full)", async () => {
    const t = setup("full", 1000);
    t.api.received = 1500;
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.api.finalized).toEqual(expect.objectContaining({ totalBytes: 1500 }));
    expect(t.status().phase).toBe("done");
  });
});

describe("trickle: one shared budget", () => {
  it("sends small requests evenly spaced at the budget: the first at once, then one per request size / budget", async () => {
    const t = setup("trickle", 4 * TRICKLE_REQUEST_BYTES, false);
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.api.count("upload")).toBe(1);
    expect(GAP_MS).toBe(2000);
    expect(t.clock.sleeps).toEqual([GAP_MS]);

    await t.clock.advance(GAP_MS - 1);
    expect(t.api.count("upload")).toBe(1); // still waiting
    await t.clock.advance(1);
    expect(t.api.count("upload")).toBe(2);
    await t.clock.advance(2 * GAP_MS);

    expect(t.api.uploads.map((u) => u.at)).toEqual([0, GAP_MS, 2 * GAP_MS, 3 * GAP_MS]);
    expect(t.api.uploads.map((u) => u.length)).toEqual(Array(4).fill(TRICKLE_REQUEST_BYTES));
    // over any stretch, no more than the budget plus the one request that may go ahead of it
    expect(4 * TRICKLE_REQUEST_BYTES).toBeLessThanOrEqual((BUDGET * 3 * GAP_MS) / 1000 + TRICKLE_REQUEST_BYTES);
    expect(t.status().phase).toBe("waiting"); // caught up, recorder still running
  });

  it("is shared by every recording: two tracks take turns within the one budget instead of each sending at it", async () => {
    const t = setup("trickle", 2 * TRICKLE_REQUEST_BYTES, false);
    const second = new FakeRecording(2 * TRICKLE_REQUEST_BYTES, "t2");
    t.uploader.add(t.asRecording);
    t.uploader.add(second as unknown as LocalRecording);
    await settle();
    expect(t.api.count("upload")).toBe(1);
    await t.clock.advance(3 * GAP_MS);
    expect(t.api.uploads.map((u) => [u.tid, u.at])).toEqual([
      ["t1", 0],
      ["t2", GAP_MS],
      ["t1", 2 * GAP_MS],
      ["t2", 3 * GAP_MS],
    ]);
  });

  it("a smaller budget from the room applies to the request that is waiting already", async () => {
    const t = setup("trickle", 3 * TRICKLE_REQUEST_BYTES, false);
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.api.count("upload")).toBe(1);
    t.state.budget = BUDGET / 4; // the call is held back: the room cut the budget
    t.uploader.refreshPolicy();
    await settle();
    await t.clock.advance(GAP_MS);
    expect(t.api.count("upload")).toBe(1);
    await t.clock.advance(3 * GAP_MS);
    expect(t.api.count("upload")).toBe(2);
    expect(t.api.uploads[1]?.at).toBe(4 * GAP_MS);
  });

  it("switching to full sends the waiting request at once and the rest back to back in full-size requests", async () => {
    const t = setup("trickle", 2 * TRICKLE_REQUEST_BYTES + FULL_REQUEST_BYTES + 5);
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.api.count("upload")).toBe(1);

    t.state.mode = "full"; // the take ended
    t.uploader.refreshPolicy();
    await settle();

    expect(t.api.uploads.map((u) => u.length)).toEqual([TRICKLE_REQUEST_BYTES, TRICKLE_REQUEST_BYTES, FULL_REQUEST_BYTES, 5]);
    expect(t.clock.now()).toBe(0); // no time passed
    expect(t.api.finalized).not.toBeNull();
    expect(t.status().phase).toBe("done");
  });

  it("paused while a request waits for its turn: it is not sent, and nothing goes until the mode recovers", async () => {
    const t = setup("trickle", 3 * TRICKLE_REQUEST_BYTES);
    t.uploader.add(t.asRecording);
    await settle();
    t.state.mode = "paused";
    t.uploader.refreshPolicy();
    await settle();
    expect(t.status().phase).toBe("paused");
    await t.clock.advance(10 * GAP_MS);
    expect(t.api.count("upload")).toBe(1);

    t.state.mode = "trickle";
    t.uploader.refreshPolicy();
    await settle();
    expect(t.api.count("upload")).toBe(2); // the budget filled while paused: one request goes at once
    expect(t.api.received).toBe(2 * TRICKLE_REQUEST_BYTES);
  });

  it("cancel() ends a budget wait at once", async () => {
    const t = setup("trickle", 2 * TRICKLE_REQUEST_BYTES, false);
    t.uploader.add(t.asRecording);
    await settle();
    t.uploader.cancel(t.asRecording);
    await settle();
    expect(t.uploader.busy()).toBe(false);
    expect(t.api.count("upload")).toBe(1);
  });
});

describe("paused", () => {
  it("sends nothing, uses no retry or backoff, shows the paused phase and resumes after refreshPolicy", async () => {
    const t = setup("paused", 2 * TRICKLE_REQUEST_BYTES);
    t.uploader.add(t.asRecording);
    await settle();

    expect(t.api.count("declare")).toBe(1); // small requests are not gated
    expect(t.api.count("trackState")).toBe(1);
    expect(t.api.count("upload")).toBe(0);
    expect(t.status()).toEqual({ phase: "paused", uploaded: 0, error: null });
    expect(t.clock.sleeps).toEqual([]);

    await t.clock.advance(30 * 60_000);
    expect(t.api.count("upload")).toBe(0);
    expect(t.clock.sleeps).toEqual([]);
    expect(t.api.count("declare")).toBe(1);
    expect(t.api.count("trackState")).toBe(1);

    t.state.mode = "trickle";
    t.uploader.refreshPolicy();
    await settle();
    expect(t.api.count("upload")).toBe(1);
    expect(t.status().phase).toBe("uploading");
    expect(t.clock.sleeps).toEqual([GAP_MS]); // the budget's spacing, not a backoff
  });

  it("resumes with full: everything goes out", async () => {
    const t = setup("paused", 2 * FULL_REQUEST_BYTES);
    t.uploader.add(t.asRecording);
    await settle();
    t.state.mode = "full";
    t.uploader.refreshPolicy();
    await settle();
    expect(t.api.uploads).toHaveLength(2);
    expect(t.status().phase).toBe("done");
    expect(t.clock.sleeps).toEqual([]);
  });

  it("a refresh that keeps it paused does nothing; the browser coming back online re-evaluates", async () => {
    const t = setup("paused", FULL_REQUEST_BYTES);
    t.uploader.add(t.asRecording);
    await settle();
    t.uploader.refreshPolicy();
    await settle();
    expect(t.api.count("upload")).toBe(0);
    expect(t.status().phase).toBe("paused");

    t.state.mode = "full"; // the input changed, nobody told the uploader ...
    win.dispatchEvent(new Event("online")); // ... but the connection came back
    await settle();
    expect(t.api.count("upload")).toBe(1);
  });

  it("a recording that stopped while paused is finalized after resume, with all its bytes", async () => {
    const t = setup("paused", FULL_REQUEST_BYTES, false);
    t.uploader.add(t.asRecording);
    await settle();
    t.recording.append(1234); // more data while paused
    t.recording.stop();
    await settle();
    expect(t.api.count("upload")).toBe(0);
    expect(t.api.finalized).toBeNull();

    t.state.mode = "full";
    t.uploader.refreshPolicy();
    await settle();
    expect(t.api.received).toBe(FULL_REQUEST_BYTES + 1234);
    expect(t.api.finalized).toEqual(expect.objectContaining({ totalBytes: FULL_REQUEST_BYTES + 1234 }));
    expect(t.status().phase).toBe("done");
  });

  it("finalize is never gated: a stopped recording with nothing left to send finalizes while paused", async () => {
    const t = setup("paused", FULL_REQUEST_BYTES);
    t.api.received = FULL_REQUEST_BYTES; // the collector already holds everything
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.api.count("upload")).toBe(0);
    expect(t.api.finalized).not.toBeNull();
    expect(t.status().phase).toBe("done");
  });

  it("cancel() while paused ends the loop and does not leave a 'paused' status behind", async () => {
    const t = setup("paused", FULL_REQUEST_BYTES);
    t.uploader.add(t.asRecording);
    await settle();
    t.uploader.cancel(t.asRecording);
    await settle();
    expect(t.uploader.busy()).toBe(false);
    expect(t.status().phase).toBe("stopped");
    expect(t.api.count("upload")).toBe(0);
  });
});

describe("terminal errors", () => {
  for (const code of ["removed", "not_admitted", "track_finalized", "session_ended"]) {
    it(`${code} from declare ends in 'stopped' without retry or backoff`, async () => {
      const t = setup("full", FULL_REQUEST_BYTES);
      t.api.declareError = new ApiError(403, code, {});
      t.uploader.add(t.asRecording);
      await settle();
      expect(t.status()).toEqual({ phase: "stopped", uploaded: 0, error: code });
      expect(t.api.count("declare")).toBe(1);
      expect(t.clock.sleeps).toEqual([]);
      await t.clock.advance(60_000);
      expect(t.api.count("declare")).toBe(1);
      expect(t.uploader.busy()).toBe(false);
    });
  }

  it("a terminal error from upload also stops for good", async () => {
    const t = setup("full", 2 * FULL_REQUEST_BYTES);
    t.api.uploadErrors = [new ApiError(403, "removed", {})];
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.status().phase).toBe("stopped");
    expect(t.status().error).toBe("removed");
    expect(t.api.count("upload")).toBe(1);
    expect(t.clock.sleeps).toEqual([]);
  });

  it("any other error still retries with backoff and then succeeds", async () => {
    const t = setup("full", FULL_REQUEST_BYTES);
    t.api.uploadErrors = [new ApiError(503, "unavailable", {})];
    t.uploader.add(t.asRecording);
    await settle();
    expect(t.status().phase).toBe("retrying");
    expect(t.clock.sleeps).toEqual([1000]);
    await t.clock.advance(1000);
    expect(t.status().phase).toBe("done");
    expect(t.api.finalized).not.toBeNull();
  });

  it("a pause after an error costs no further backoff or retry", async () => {
    const t = setup("full", 2 * FULL_REQUEST_BYTES);
    t.api.uploadErrors = [new ApiError(503, "unavailable", {})];
    t.uploader.add(t.asRecording);
    await settle();
    t.state.mode = "paused";
    await t.clock.advance(1000); // the retry fires, then meets the gate
    expect(t.status().phase).toBe("paused");
    expect(t.clock.sleeps).toEqual([1000]);
    t.state.mode = "full";
    t.uploader.refreshPolicy();
    await settle();
    expect(t.status().phase).toBe("done");
    expect(t.clock.sleeps).toEqual([1000]); // no extra backoff
  });
});

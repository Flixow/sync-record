import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_LIMIT_BYTES, HoldLimitError, LocalRecording, UPLOADED_KEEP_MS, isQuotaError, type RecordingMeta } from "../../src/web/lib/opfs.js";
import { bytesPerSecond, liveStorageLevel, minutesAt, recordingRate, storageLevel } from "../../src/web/lib/storage-math.js";

const MB = 1024 * 1024;

describe("live storage check", () => {
  it("the reported incident: 95.3 MB of browser storage at the requested audio and camera bitrates is 5 minutes, an alarm", () => {
    const free = 95.3 * MB;
    const requested = bytesPerSecond(["audio", "camera"]);
    expect(minutesAt(free, requested)).toBe(5);
    expect(liveStorageLevel(free, requested)).toBe("critical");
  });

  it("uses what the recorders actually wrote once they ran 20 s, the requested bitrate before", () => {
    // a still camera: 60 s at 40 KB/s, far below the 312.5 KB/s asked for
    const camera = { kind: "camera" as const, bytes: 60 * 40_000, seconds: 60 };
    const audio = { kind: "audio" as const, bytes: 60 * 16_000, seconds: 60 };
    expect(recordingRate([camera, audio])).toBe(56_000);
    expect(recordingRate([{ ...camera, bytes: 1000, seconds: 5 }])).toBe(bytesPerSecond(["camera"]));
    expect(recordingRate([])).toBe(0);
  });

  it("stays quiet when the headroom is comfortable and warns under 30 and 10 minutes at the measured rate", () => {
    const rate = 56_000;
    expect(liveStorageLevel(10 * 1024 * MB, rate)).toBe("ok"); // Chrome's fixed "usage + 10 GiB": over 3 hours
    expect(liveStorageLevel(rate * 60 * 30, rate)).toBe("ok");
    expect(liveStorageLevel(rate * 60 * 30 - 1, rate)).toBe("low");
    expect(liveStorageLevel(rate * 60 * 10 - 1, rate)).toBe("critical");
    expect(liveStorageLevel(0, 0)).toBe("ok"); // nothing records
  });

  it("an audio-only recording with 400 MB left is no alarm any more (the old absolute 500 MB floor called it critical): it holds 7 hours", () => {
    expect(storageLevel(400 * MB, ["audio"])).toBe("ok");
    expect(liveStorageLevel(400 * MB, bytesPerSecond(["audio"]))).toBe("ok");
  });
});

// ---- an in-memory origin private file system with a quota --------------------------------------------------------

class FakeFs {
  quota = Number.POSITIVE_INFINITY;
  readonly root = new FakeDir(this);
  used(): number {
    return this.root.size();
  }
}

class FakeFileHandle {
  readonly kind = "file";
  constructor(
    private readonly dir: FakeDir,
    readonly name: string,
  ) {}
  async getFile(): Promise<Blob> {
    const file = this.dir.files.get(this.name);
    if (!file) throw new DOMException(`${this.name} is gone`, "NotFoundError");
    return file;
  }
  async createWritable(): Promise<{ write(data: Blob | string): Promise<void>; close(): Promise<void>; abort(): Promise<void> }> {
    const { dir, name } = this;
    const parts: Blob[] = [];
    return {
      async write(data) {
        const blob = typeof data === "string" ? new Blob([data]) : data;
        const others = dir.fs.used() - (dir.files.get(name)?.size ?? 0);
        if (others + blob.size > dir.fs.quota) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        parts.push(blob);
      },
      async close() {
        dir.files.set(name, new Blob(parts));
      },
      async abort() {},
    };
  }
}

class FakeDir {
  readonly kind = "directory";
  readonly files = new Map<string, Blob>();
  readonly dirs = new Map<string, FakeDir>();
  constructor(readonly fs: FakeFs) {}
  size(): number {
    let total = 0;
    for (const file of this.files.values()) total += file.size;
    for (const dir of this.dirs.values()) total += dir.size();
    return total;
  }
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDir> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) throw new DOMException(name, "NotFoundError");
      dir = new FakeDir(this.fs);
      this.dirs.set(name, dir);
    }
    return dir;
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
    if (!this.files.has(name)) {
      if (!options?.create) throw new DOMException(name, "NotFoundError");
      this.files.set(name, new Blob([])); // like OPFS: the empty file exists before anything is written
    }
    return new FakeFileHandle(this, name);
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.dirs.delete(name)) throw new DOMException(name, "NotFoundError");
  }
  async *entries(): AsyncGenerator<[string, FakeFileHandle | FakeDir]> {
    for (const name of [...this.files.keys()]) yield [name, new FakeFileHandle(this, name)];
    for (const [name, dir] of [...this.dirs]) yield [name, dir];
  }
}

let fs: FakeFs;

beforeEach(() => {
  fs = new FakeFs();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => fs.root } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const SID = "sess-1";

function meta(recordingId: string, extra: Partial<RecordingMeta> = {}): RecordingMeta {
  return {
    version: 1,
    recordingId,
    sessionId: SID,
    participantId: "p1",
    trackId: `trk-${recordingId}`,
    kind: "camera",
    mime: "video/webm",
    settings: {},
    startCallClientMs: 1000,
    startClientMs: 1000,
    offsetMs: 0,
    rttMs: 10,
    declareSamples: [],
    state: "recording",
    endClientMs: null,
    endReason: null,
    complete: false,
    declared: true,
    clockSamples: [],
    markers: [],
    ...extra,
  };
}

/** Chunk `seq` of the fake track: 100 bytes, every one of them the chunk's own number. */
const chunk = (seq: number): Blob => new Blob([new Uint8Array(100).fill(seq)]);
const bytesOf = async (blob: Blob): Promise<number[]> => [...new Uint8Array(await blob.arrayBuffer())];
const expected = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, i) => Math.floor((from + i) / 100));

async function recordingDir(recordingId: string): Promise<FakeDir> {
  return (await (await fs.root.getDirectoryHandle("syncrecord")).getDirectoryHandle(SID)).getDirectoryHandle(recordingId);
}
const chunkFiles = async (recordingId: string): Promise<string[]> => [...(await recordingDir(recordingId)).files.keys()].filter((name) => name !== "meta.json").sort();

describe("local recording store", () => {
  it("removes chunks the collector confirmed, and a page opened after a crash still knows where the track stands", async () => {
    const recording = await LocalRecording.create(meta("r1"));
    for (let seq = 0; seq < 5; seq += 1) await recording.append(chunk(seq));
    await recording.release(250); // chunks 0 and 1 are confirmed whole, chunk 2 only half: it stays
    expect(await chunkFiles("r1")).toEqual(["c000002_200", "c000003_300", "c000004_400"]);
    expect([recording.totalBytes, recording.localBytes, recording.releasedBytes, recording.chunkCount]).toEqual([500, 300, 200, 5]);
    expect(await bytesOf(await recording.read(250, 1000))).toEqual(expected(250, 500));
    await expect(recording.read(150, 10)).rejects.toThrow(/removed from this device/);

    const [reopened] = await LocalRecording.list(SID);
    expect([reopened!.totalBytes, reopened!.releasedBytes, reopened!.chunkCount]).toEqual([500, 200, 5]);
    expect(await bytesOf(await reopened!.read(200, 1000))).toEqual(expected(200, 500));
  });

  it("a recording whose chunks all left the device reopens with its size from the metadata", async () => {
    const recording = await LocalRecording.create(meta("r1"));
    for (let seq = 0; seq < 3; seq += 1) await recording.append(chunk(seq));
    await recording.release(300);
    expect(await chunkFiles("r1")).toEqual([]);
    const [reopened] = await LocalRecording.list(SID);
    expect([reopened!.totalBytes, reopened!.localBytes, reopened!.chunkCount]).toEqual([300, 0, 3]);
  });

  it("holds the chunks a full storage refuses, uploads them from memory and writes them once room returns: nothing is lost", async () => {
    const recording = await LocalRecording.create(meta("r1"));
    fs.quota = fs.used() + 250; // room for two chunks and the metadata
    for (let seq = 0; seq < 5; seq += 1) await recording.append(chunk(seq)); // never rejects for a full storage
    expect(recording.heldBytes).toBe(300);
    expect(isQuotaError(recording.writeError)).toBe(true);
    expect(recording.totalBytes).toBe(500);
    // the whole track is readable, from disk and from memory, in order: the uploader takes it from here
    expect(await bytesOf(await recording.read(0, 1000))).toEqual(expected(0, 500));

    // a tab killed now keeps what is on disk: an unbroken prefix (the refused chunk left only an empty file)
    const [afterCrash] = await LocalRecording.list(SID);
    expect(afterCrash!.totalBytes).toBe(200);
    expect(await bytesOf(await afterCrash!.read(0, 1000))).toEqual(expected(0, 200));

    // the collector confirms the first two chunks: they leave the device and two held chunks fit in their room
    await recording.release(200);
    expect(recording.heldBytes).toBe(100);
    expect(await chunkFiles("r1")).toEqual(["c000002_200", "c000003_300", "c000004_400"]);
    expect(await bytesOf(await recording.read(200, 1000))).toEqual(expected(200, 500));

    // the collector confirms the rest: the held chunk goes from memory; the storage counts as refusing until a write succeeds again
    await recording.release(500);
    expect([recording.heldBytes, recording.localBytes]).toEqual([0, 0]);
    expect(isQuotaError(recording.writeError)).toBe(true);
    expect(await chunkFiles("r1")).toEqual([]);
    await recording.append(chunk(5));
    expect([recording.heldBytes, recording.writeError, recording.totalBytes]).toEqual([0, null, 600]);
    expect(await chunkFiles("r1")).toEqual(["c000005_500"]);
  });

  it("refuses a chunk only once the held chunks reach the hold limit", async () => {
    const recording = await LocalRecording.create(meta("r1"));
    fs.quota = fs.used(); // nothing fits
    const big = (): Blob => ({ size: 100 * MB }) as Blob; // the fake storage refuses it before reading it
    await recording.append(big());
    await recording.append(big());
    expect(recording.heldBytes).toBe(200 * MB);
    expect(200 * MB + 100 * MB).toBeGreaterThan(HOLD_LIMIT_BYTES);
    await expect(recording.append(big())).rejects.toBeInstanceOf(HoldLimitError);
    expect(recording.totalBytes).toBe(200 * MB); // the refused chunk is not counted, the held ones still are
  });

  it("keeps reading recordings an earlier version wrote (chunk names without an offset)", async () => {
    const dir = await (await (await fs.root.getDirectoryHandle("syncrecord", { create: true })).getDirectoryHandle(SID, { create: true })).getDirectoryHandle("old", { create: true });
    dir.files.set("meta.json", new Blob([JSON.stringify(meta("old", { state: "stopped" }))]));
    for (let seq = 0; seq < 3; seq += 1) dir.files.set(`c00000${seq}`, chunk(seq));
    const [old] = await LocalRecording.list(SID);
    expect(old!.totalBytes).toBe(300);
    expect(await bytesOf(await old!.read(50, 200))).toEqual(expected(50, 250));
    await old!.release(200);
    expect(await chunkFiles("old")).toEqual(["c000002"]);
  });

  it("an old-style recording on a full storage keeps the files it cannot place until its metadata saves: nothing it still needs goes", async () => {
    const dir = await (await (await fs.root.getDirectoryHandle("syncrecord", { create: true })).getDirectoryHandle(SID, { create: true })).getDirectoryHandle("old", { create: true });
    dir.files.set("meta.json", new Blob([JSON.stringify(meta("old", { state: "stopped" }))]));
    for (let seq = 0; seq < 3; seq += 1) dir.files.set(`c00000${seq}`, chunk(seq));
    const [old] = await LocalRecording.list(SID);
    fs.quota = fs.used(); // the metadata cannot be saved
    await old!.release(200);
    expect(await chunkFiles("old")).toEqual(["c000000", "c000001", "c000002"]);
    // a tab killed now: the stale metadata still places every chunk, the last one is still there to upload
    const [afterCrash] = await LocalRecording.list(SID);
    expect([afterCrash!.totalBytes, afterCrash!.localBytes]).toEqual([300, 300]);
    expect(await bytesOf(await afterCrash!.read(200, 100))).toEqual(expected(200, 300));

    fs.quota = Number.POSITIVE_INFINITY;
    await old!.release(300); // the metadata saves now: the files of both releases go
    expect(await chunkFiles("old")).toEqual([]);
    const [reopened] = await LocalRecording.list(SID);
    expect([reopened!.totalBytes, reopened!.localBytes]).toEqual([300, 0]);
  });

  it("a reopen removes the files of chunks the saved metadata counts as released, and places the rest", async () => {
    const dir = await (await (await fs.root.getDirectoryHandle("syncrecord", { create: true })).getDirectoryHandle(SID, { create: true })).getDirectoryHandle("old", { create: true });
    dir.files.set("meta.json", new Blob([JSON.stringify(meta("old", { state: "stopped", releasedChunks: 2, releasedBytes: 200 }))]));
    for (let seq = 0; seq < 3; seq += 1) dir.files.set(`c00000${seq}`, chunk(seq));
    const [old] = await LocalRecording.list(SID);
    expect([old!.totalBytes, old!.localBytes, old!.releasedBytes]).toEqual([300, 100, 200]);
    expect(await bytesOf(await old!.read(200, 100))).toEqual(expected(200, 300));
    expect(await chunkFiles("old")).toEqual(["c000002"]);
  });

  it("frees uploaded recordings in every session, also the full copies earlier versions kept, and never touches one that is not uploaded", async () => {
    const now = Date.now();
    const root = await fs.root.getDirectoryHandle("syncrecord", { create: true });
    const put = async (sid: string, id: string, extra: Partial<RecordingMeta>, chunks: number): Promise<void> => {
      const dir = await (await root.getDirectoryHandle(sid, { create: true })).getDirectoryHandle(id, { create: true });
      dir.files.set("meta.json", new Blob([JSON.stringify({ ...meta(id, extra), sessionId: sid })]));
      for (let seq = 0; seq < chunks; seq += 1) dir.files.set(`c00000${seq}`, chunk(seq)); // the old layout
    };
    await put("old-session", "uploaded", { state: "stopped", complete: true, endClientMs: now - 3600_000 }, 4);
    await put("old-session", "unfinished", { state: "stopped", complete: false, endClientMs: now - UPLOADED_KEEP_MS * 2 }, 3);
    await put("older-session", "long-gone", { state: "stopped", complete: true, endClientMs: now - UPLOADED_KEEP_MS - 1 }, 2);
    await put("open-session", "shown", { state: "stopped", complete: true, endClientMs: now - UPLOADED_KEEP_MS - 1 }, 1); // the page lists it: its uploader frees it

    expect(await LocalRecording.releaseUploaded(now, "open-session")).toBe(600);

    const left = await LocalRecording.list();
    const byId = new Map(left.map((recording) => [recording.meta.recordingId, recording]));
    expect([...byId.keys()].sort()).toEqual(["shown", "unfinished", "uploaded"]);
    expect([byId.get("uploaded")!.localBytes, byId.get("uploaded")!.totalBytes]).toEqual([0, 400]); // its size stays known for the list
    expect([byId.get("unfinished")!.localBytes, byId.get("unfinished")!.totalBytes]).toEqual([300, 300]); // untouched, however old
    expect(byId.get("shown")!.localBytes).toBe(100);
  });
});

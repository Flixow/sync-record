// Local recording store on the Origin Private File System.
//
// Layout: syncrecord/<sessionId>/<recordingId>/{meta.json, c000000_0, c000001_<offset>, ...}
// Every MediaRecorder chunk is its own file, written whole and closed before the
// next one, so a killed tab loses at most the chunk being written. Chunks are NOT
// standalone media: only chunk 0 has the WebM header, so order is the index order.
// A chunk's name carries its index and the byte offset where it starts in the track,
// so the chunks left on the device describe themselves after the ones before them
// were removed. Names without an offset (`c000000`) come from earlier versions; such
// a recording always starts at chunk 0.
//
// The browser gives this app a limited share of storage, so what the collector has
// confirmed leaves the device as soon as it is confirmed (`release`). A chunk the
// storage refuses (full, or failing) is held in memory instead: it uploads from
// there and is written when there is room again. Only past HOLD_LIMIT_BYTES does
// `append` refuse a chunk; what was recorded until then stays and uploads.

import type { ClockSample, EndReason, MarkerRecord, StartReason, StudioTrackInfo, TrackKind } from "../../shared/protocol.js";

export interface RecordingMeta {
  version: 1;
  recordingId: string;
  sessionId: string;
  participantId: string;
  trackId: string;
  kind: TrackKind;
  mime: string;
  settings: Record<string, number | string | boolean | null>;
  /** What made the recorder start; absent in recordings made before it was kept. */
  startedBy?: StartReason;
  /** The take the recorder started in. */
  take?: number;
  /** Studio recordings only: the studio and seat the picture shows (declared with the track, kept here so a recording found after a crash declares itself the same way). */
  studio?: StudioTrackInfo;
  startCallClientMs: number;
  startClientMs: number;
  offsetMs: number;
  rttMs: number;
  declareSamples: ClockSample[];
  state: "recording" | "stopped";
  endClientMs: number | null;
  /** Client clock instant of the last chunk of data before the stop was asked for. */
  lastSampleClientMs?: number;
  endReason: EndReason | null;
  /** Set once the collector confirmed the finished track. */
  complete: boolean;
  declared: boolean;
  clockSamples: ClockSample[];
  markers: MarkerRecord[];
  /** Chunks the collector confirmed and this device removed (the first of them is chunk 0); absent: none. */
  releasedChunks?: number;
  /** Their bytes: where the first chunk still on this device starts in the track. */
  releasedBytes?: number;
}

/** Bytes of chunks one recording may hold in memory while the storage refuses them; past it `append` refuses the next chunk. */
export const HOLD_LIMIT_BYTES = 256 * 1024 * 1024;

/** How long a fully uploaded recording keeps its metadata on the device (its data goes at once): the session's page lists it as uploaded until then. */
export const UPLOADED_KEEP_MS = 7 * 24 * 3600 * 1000;

const ROOT = "syncrecord";
const META = "meta.json";
const chunkName = (seq: number, offset: number): string => `c${String(seq).padStart(6, "0")}_${offset}`;
const CHUNK_PATTERN = /^c(\d{6})(?:_(\d+))?$/;

/** The storage refused chunks until `HOLD_LIMIT_BYTES` were held in memory, and the upload did not take them off: the recording cannot take more. */
export class HoldLimitError extends Error {
  constructor(readonly heldBytes: number) {
    super("the browser storage for this app is full and the upload is not keeping up");
    this.name = "HoldLimitError";
  }
}

/** True for the error a full browser storage gives a write. */
export function isQuotaError(error: unknown): boolean {
  return error instanceof DOMException ? error.name === "QuotaExceededError" : (error as { name?: unknown } | null)?.name === "QuotaExceededError";
}

async function root(): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT, { create: true });
}

async function writeWhole(dir: FileSystemDirectoryHandle, name: string, data: Blob | string): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(data);
  } catch (error) {
    // a write the storage refused leaves the file as it was, not half written
    await writable.abort().catch(() => undefined);
    throw error;
  }
  await writable.close();
}

/** One chunk the device still has: on disk, or `held` in memory until the storage takes it. */
interface LocalChunk {
  name: string;
  size: number;
  /** Where the chunk starts in the track. */
  offset: number;
  held: Blob | null;
}

export class LocalRecording {
  /** Every write, release and directory change of this recording runs here, one after another. */
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  /** Index of the first chunk in `chunks`: the chunks before it were released. */
  private first: number;
  private released: number;
  private localTotal: number;
  private heldTotal = 0;
  /** Index of the next chunk to write: every chunk before it is on disk or released. */
  private written: number;
  /** Why the last write failed while chunks are held; null when every chunk is on disk. */
  writeError: unknown = null;
  /** Released chunk files kept on disk until the metadata that counts them as released is saved (see `release`). */
  private unremoved: string[] = [];

  private constructor(
    private readonly dir: FileSystemDirectoryHandle,
    readonly meta: RecordingMeta,
    first: number,
    released: number,
    private chunks: LocalChunk[],
  ) {
    this.first = first;
    this.released = released;
    this.localTotal = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
    this.written = first + chunks.length;
  }

  get chunkCount(): number {
    return this.first + this.chunks.length;
  }

  /** Every byte of the track, also the bytes the collector confirmed and this device removed. */
  get totalBytes(): number {
    return this.released + this.localTotal;
  }

  /** Bytes the device still has (on disk or held in memory). */
  get localBytes(): number {
    return this.localTotal;
  }

  /** Bytes the collector confirmed and this device removed: the track before them can only come from the server. */
  get releasedBytes(): number {
    return this.released;
  }

  /** Bytes the storage refused that wait in memory (they are lost if the tab closes before they upload). */
  get heldBytes(): number {
    return this.heldTotal;
  }

  static async create(meta: RecordingMeta): Promise<LocalRecording> {
    const session = await (await root()).getDirectoryHandle(meta.sessionId, { create: true });
    const dir = await session.getDirectoryHandle(meta.recordingId, { create: true });
    const recording = new LocalRecording(dir, meta, 0, 0, []);
    // A full storage must not keep the recorder from starting: the chunks are held and upload, and the metadata is written with the next save.
    await recording.saveMeta();
    return recording;
  }

  static async list(sessionId?: string): Promise<LocalRecording[]> {
    const base = await root();
    const sessions: [string, FileSystemDirectoryHandle][] = [];
    for await (const [name, handle] of base.entries()) {
      if (handle.kind === "directory" && (sessionId === undefined || name === sessionId)) {
        sessions.push([name, handle as FileSystemDirectoryHandle]);
      }
    }
    const found: LocalRecording[] = [];
    for (const [, session] of sessions) {
      for await (const [, handle] of session.entries()) {
        if (handle.kind !== "directory") continue;
        const recording = await LocalRecording.open(handle as FileSystemDirectoryHandle);
        if (recording) found.push(recording);
      }
    }
    return found.sort((a, b) => a.meta.startClientMs - b.meta.startClientMs);
  }

  /**
   * Frees what the collector already holds, in every session on this device but `exceptSession` (the one the page shows: its uploader
   * frees its recordings, and its list stays as shown): the chunks of fully uploaded recordings (also the copies earlier versions kept
   * until the user deleted them) at once, and their metadata once `UPLOADED_KEEP_MS` passed since they ended. A recording that is not
   * fully uploaded is never touched. Returns the bytes freed.
   */
  static async releaseUploaded(nowMs = Date.now(), exceptSession?: string): Promise<number> {
    let freed = 0;
    for (const recording of await LocalRecording.list()) {
      if (!recording.meta.complete || recording.meta.sessionId === exceptSession) continue;
      freed += recording.localBytes;
      if (nowMs - (recording.meta.endClientMs ?? recording.meta.startClientMs) > UPLOADED_KEEP_MS) await recording.remove().catch(() => undefined);
      else await recording.release(recording.totalBytes);
    }
    return freed;
  }

  private static async open(dir: FileSystemDirectoryHandle): Promise<LocalRecording | null> {
    let meta: RecordingMeta;
    try {
      const file = await (await dir.getFileHandle(META)).getFile();
      meta = JSON.parse(await file.text()) as RecordingMeta;
    } catch {
      return null; // not a recording directory, or metadata lost
    }
    const releasedChunks = meta.releasedChunks ?? 0;
    const releasedBytes = meta.releasedBytes ?? 0;
    const found = new Map<number, { name: string; size: number; offset: number | null }>();
    for await (const [name, handle] of dir.entries()) {
      const match = CHUNK_PATTERN.exec(name);
      if (!match || handle.kind !== "file") continue;
      const seq = Number(match[1]);
      if (seq < releasedChunks) {
        // released (the collector has it) while its file could not be removed yet
        await dir.removeEntry(name).catch(() => undefined);
        continue;
      }
      // a chunk another page released while this one lists them is simply not there
      const size = await (handle as FileSystemFileHandle).getFile().then((file) => file.size, () => null);
      if (size !== null) found.set(seq, { name, size, offset: match[2] === undefined ? null : Number(match[2]) });
    }
    const lowest = Math.min(...found.keys());
    const head = found.get(lowest);
    // Where the first chunk on the device starts: chunk 0 at 0, a named chunk where its name says, an old-style one only where the metadata says.
    const start = head === undefined ? null : lowest === 0 ? 0 : (head.offset ?? (lowest === releasedChunks ? releasedBytes : null));
    if (head === undefined || start === null) return new LocalRecording(dir, meta, releasedChunks, releasedBytes, []);
    // Only an unbroken run of chunks counts: a chunk after a gap is not decodable.
    const chunks: LocalChunk[] = [];
    let offset = start;
    for (let seq = lowest; found.has(seq); seq += 1) {
      const chunk = found.get(seq)!;
      if (chunk.offset !== null && chunk.offset !== offset) break;
      chunks.push({ name: chunk.name, size: chunk.size, offset, held: null });
      offset += chunk.size;
    }
    return new LocalRecording(dir, meta, lowest, start, chunks);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /** Runs `step` after every earlier write, release or directory change of this recording. */
  private serial(step: () => Promise<void>): Promise<void> {
    const job = this.queue.then(step);
    this.queue = job.catch(() => undefined);
    return job;
  }

  /** Resolves on the next appended chunk or metadata change. */
  nextChange(): Promise<void> {
    return new Promise((resolve) => {
      const off = this.onChange(() => {
        off();
        resolve();
      });
    });
  }

  /**
   * Takes a chunk: it is readable (and uploadable) at once and written to the device in arrival order. A chunk the storage refuses
   * stays held in memory and is written again with the next chunk or release. Rejects with `HoldLimitError` only when the held
   * chunks reached `HOLD_LIMIT_BYTES`; the chunk is then not taken.
   */
  append(chunk: Blob): Promise<void> {
    if (this.heldTotal > 0 && this.heldTotal + chunk.size > HOLD_LIMIT_BYTES) return Promise.reject(new HoldLimitError(this.heldTotal));
    const seq = this.chunkCount;
    const offset = this.totalBytes;
    this.chunks.push({ name: chunkName(seq, offset), size: chunk.size, offset, held: chunk });
    this.localTotal += chunk.size;
    this.heldTotal += chunk.size;
    this.notify();
    return this.serial(() => this.writeHeld());
  }

  /**
   * Writes the held chunks in order and stops at the first one the storage refuses (it is tried again later). `writeError` stays
   * until a write succeeds again, also when the upload took the held chunks off meanwhile: the storage is still refusing.
   */
  private async writeHeld(): Promise<void> {
    while (this.written < this.chunkCount) {
      const chunk = this.chunks[this.written - this.first];
      if (chunk?.held) {
        try {
          await writeWhole(this.dir, chunk.name, chunk.held);
        } catch (error) {
          const first = this.writeError === null;
          this.writeError = error;
          if (first) this.notify();
          return;
        }
        this.heldTotal -= chunk.size;
        chunk.held = null;
        if (this.writeError !== null) {
          this.writeError = null;
          this.notify();
        }
      }
      this.written += 1;
    }
  }

  /** Resolves when every queued write was tried, and tries the held chunks once more; the ones the storage still refuses stay held (`heldBytes`). */
  flush(): Promise<void> {
    return this.serial(() => this.writeHeld());
  }

  /** Writes the metadata. A failure (a full storage) is not fatal: the copy in memory is what this page uses, and the next save writes it. False when it failed. */
  async saveMeta(): Promise<boolean> {
    try {
      await writeWhole(this.dir, META, JSON.stringify(this.meta));
      return true;
    } catch {
      return false;
    } finally {
      this.notify();
    }
  }

  /**
   * The collector confirmed the track up to `confirmedBytes`: every whole chunk before it leaves the device (from disk, or from memory
   * if it was held), and held chunks after it are written into the room that made. Chunks it did not confirm are never removed.
   */
  release(confirmedBytes: number): Promise<void> {
    return this.serial(async () => {
      let count = 0;
      while (count < this.chunks.length && this.chunks[count]!.offset + this.chunks[count]!.size <= confirmedBytes) count += 1;
      if (count === 0) return;
      const gone = this.chunks.splice(0, count);
      for (const chunk of gone) {
        this.localTotal -= chunk.size;
        if (chunk.held) this.heldTotal -= chunk.size;
      }
      const last = gone[gone.length - 1]!;
      this.first += count;
      this.released = last.offset + last.size;
      this.written = Math.max(this.written, this.first);
      this.meta.releasedChunks = this.first;
      this.meta.releasedBytes = this.released;
      // The metadata first: a tab killed in between finds the chunks it still has by their names. An old-style chunk name carries no
      // offset, so while the next chunk on disk is one, its files stay until the metadata saves: a reopen places it from that.
      const saved = await this.saveMeta();
      this.unremoved.push(...gone.map((chunk) => chunk.name));
      const next = this.chunks[0];
      const placeable = next === undefined || CHUNK_PATTERN.exec(next.name)?.[2] !== undefined;
      if (saved || placeable) {
        // a chunk that was only held has no file (or the empty one a refused write left)
        for (const name of this.unremoved.splice(0)) await this.dir.removeEntry(name).catch(() => undefined);
      }
      if (this.writeError !== null) await this.writeHeld();
      this.notify();
    });
  }

  /** Reads up to `max` bytes starting at byte `offset` of the track. The bytes before `releasedBytes` are on the server only. */
  async read(offset: number, max: number): Promise<Blob> {
    if (offset < this.released) throw new Error(`bytes before ${this.released} were uploaded and removed from this device`);
    const parts: Blob[] = [];
    let remaining = max;
    for (const chunk of this.chunks.slice()) {
      if (remaining <= 0) break;
      const end = chunk.offset + chunk.size;
      if (end <= offset) continue;
      const data = chunk.held ?? (await (await this.dir.getFileHandle(chunk.name)).getFile());
      const from = Math.max(0, offset - chunk.offset);
      const slice = data.slice(from, Math.min(chunk.size, from + remaining));
      parts.push(slice);
      remaining -= slice.size;
      offset += slice.size;
    }
    return new Blob(parts);
  }

  /** The whole track as one Blob, for "download to disk"; only while nothing of it was released. */
  async toBlob(): Promise<Blob> {
    return this.read(0, Number.MAX_SAFE_INTEGER);
  }

  async remove(): Promise<void> {
    const parent = await root();
    const session = await parent.getDirectoryHandle(this.meta.sessionId);
    await session.removeEntry(this.meta.recordingId, { recursive: true });
  }
}

export function newId(): string {
  return crypto.randomUUID();
}

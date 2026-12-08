import { execFile } from "node:child_process";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Storage } from "./storage/index.js";

const run = promisify(execFile);
const REMUX_TIMEOUT_MS = 30 * 60_000;

/**
 * Chrome's Matroska muxer writes no frame durations. For VP8 and VP9 FFmpeg then assumes 30 fps, for H.264 it gives every
 * frame 1 ms: the file's duration ends 1 ms after the last frame starts, and the frame rate conversion of the conform holds
 * that frame two slots too long, which failed its duration check (S-1160). Each H.264 frame therefore gets the time until
 * the next one (the last the duration of the one before), so the file ends where its last frame does. Chrome's H.264 has no
 * reordered frames, so the next packet is the next picture. The `setts` of FFmpeg 5.1 (the one in the image) has these variables.
 */
const FRAME_DURATIONS_BSF = String.raw`setts=duration=if(eq(NEXT_PTS\,NOPTS)\,PREV_OUTDURATION\,NEXT_PTS-PTS)`;

export interface RemuxResult {
  bytes: number;
  durationSec: number | null;
}

export interface RemuxOptions {
  ffmpegPath: string;
  ffprobePath: string;
}

/**
 * Concatenates the raw parts of one track in offset order, remuxes them with
 * `ffmpeg -c copy` (no re-encode) into a seekable file and stores the result.
 * The container follows the extension of `outputKey` (see `recordingExtension`).
 *
 * MediaRecorder chunks are not standalone: only the first part carries the EBML
 * header (Chrome writes Matroska for both WebM and Matroska output), so the
 * parts must be joined in order before ffmpeg sees them.
 */
export async function remuxTrack(
  storage: Storage,
  partKeys: string[],
  outputKey: string,
  options: RemuxOptions,
): Promise<RemuxResult> {
  if (partKeys.length === 0) throw new Error("track has no data");
  const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-remux-"));
  try {
    const joined = path.join(dir, "joined.bin");
    const output = path.join(dir, `output${path.extname(outputKey)}`);

    const file = await open(joined, "w");
    try {
      for (const key of partKeys) {
        for await (const chunk of await storage.readStream(key)) await file.write(chunk as Buffer);
      }
    } finally {
      await file.close();
    }

    // Chunked MediaRecorder output has no Duration and no Cues; rewriting the
    // container fixes both without touching the encoded frames.
    // An .mkv output is an H.264 recording (see `recordingExtension`).
    const durations = path.extname(outputKey) === ".mkv" ? ["-bsf:v", FRAME_DURATIONS_BSF] : [];
    await run(options.ffmpegPath, ["-y", "-v", "error", "-protocol_whitelist", "file", "-f", "matroska", "-i", joined, "-c", "copy", ...durations, "-cues_to_front", "1", output], {
      timeout: REMUX_TIMEOUT_MS,
    });

    const info = await stat(output);
    if (info.size === 0) throw new Error("ffmpeg produced an empty file");
    await storage.putFile(outputKey, output);
    return { bytes: info.size, durationSec: await probeDuration(options.ffprobePath, output) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function probeDuration(ffprobePath: string, file: string): Promise<number | null> {
  try {
    const { stdout } = await run(ffprobePath, ["-v", "error", "-show_entries", "format=duration", "-of", "json", file]);
    const value = Number((JSON.parse(stdout) as { format?: { duration?: string } }).format?.duration);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Resolves when ffmpeg is runnable; used for a startup warning. */
export async function checkFfmpeg(ffmpegPath: string): Promise<boolean> {
  try {
    await run(ffmpegPath, ["-version"]);
    return true;
  } catch {
    return false;
  }
}


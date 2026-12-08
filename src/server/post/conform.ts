import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CONFORM_SAMPLE_RATE, LEVEL_FLOOR_DB, LEVEL_FRAME_MS, PEAKS_PER_SECOND, PROXY_HEIGHT, frameMs, type JobRecord, type ProjectFile, type ProjectSource } from "../../shared/project.js";
import type { Config } from "../config.js";
import { autoTrimLeadIn } from "./edl-store.js";
import { ffmpeg, runTool } from "./exec.js";
import { boostFilter, microphoneLevels } from "./mic-levels.js";
import { parseMeasuredLufs, previewGainDb, PREVIEW_TARGET_LUFS } from "./preview-loudness.js";
import type { JobContext } from "./jobs.js";
import type { ProjectStore } from "./projects.js";
import { startWorker, workerError } from "./worker.js";

const run = promisify(execFile);

/** Sample rate the drift correction resamples through: asetrate takes an integer, so a high rate keeps its error below 3 ppm. */
const DRIFT_PIVOT_RATE = 384_000;

const exists = (file: string): Promise<boolean> => stat(file).then(() => true, () => false);

async function durationOf(ffprobePath: string, file: string): Promise<number> {
  const { stdout } = await run(ffprobePath, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(stdout.trim());
}

/**
 * Where a video file ends on its own timeline. The container's duration counts from the first frame, which sits one
 * frame after zero when the start offset rounds up to the next frame (the proxy then starts with an empty edit, not
 * with a frame), so the duration alone is up to a frame short of the position the last frame ends at.
 */
export async function timelineEndOf(ffprobePath: string, file: string): Promise<number> {
  const { stdout } = await run(ffprobePath, ["-v", "error", "-show_entries", "format=start_time,duration", "-of", "default=nw=1", file]);
  const value = (key: string): number => Number(new RegExp(`^${key}=(.+)$`, "m").exec(stdout)?.[1] ?? "NaN");
  return value("start_time") + value("duration");
}

/**
 * The audio filter that puts a source on the project timeline: gaps filled, drift correction, start offset, padding to
 * the project length. The length is counted in samples, never in timestamps: a recording whose timestamps run ahead of
 * or behind its samples (a dropped or overlapping packet, which browsers produce now and then) still ends on the sample
 * the project ends on. Trimming by timestamp (`atrim=end`) let such a file run 50-60 ms long, which failed the
 * duration check of the conform job.
 */
export function audioConformFilter(source: Pick<ProjectSource, "rate" | "driftApplied" | "offsetMs">, projectDurationSec: number): string {
  const projectSamples = Math.round(projectDurationSec * CONFORM_SAMPLE_RATE);
  // A gap in the timestamps (a dropped packet) is filled with silence so the samples stay on the clock. The hard
  // compensation threshold is lowered to 20 ms because a dropped Opus packet is 20-60 ms, under the default 100 ms.
  // `first_pts` is left out on purpose: with it the ffmpeg of Debian 12 (5.1, the one in the image) fills a gap with as
  // much silence as the gap's position on the timeline; the timestamps start at 0 after `asetpts` anyway.
  const chain: string[] = ["asetpts=PTS-STARTPTS", "aresample=async=1000:min_hard_comp=0.02"];
  if (source.driftApplied) {
    chain.push(`aresample=${DRIFT_PIVOT_RATE}`, `asetrate=${Math.round(DRIFT_PIVOT_RATE * source.rate)}`, `aresample=${CONFORM_SAMPLE_RATE}`);
  } else {
    // The sample counts below are in the rate of the project, not of the recording.
    chain.push(`aresample=${CONFORM_SAMPLE_RATE}`);
  }
  if (source.offsetMs > 0) chain.push(`adelay=${source.offsetMs.toFixed(3)}ms:all=1`);
  chain.push(`apad=whole_len=${projectSamples}`, `atrim=end_sample=${projectSamples}`);
  return chain.join(",");
}

/**
 * An input opened with `-ss` before `-i` (see render-windows.ts): `sourceSec` is where it was opened in the source (the project
 * time of the window start, through the drift and the offset of the source) and `offsetMs` the offset that is left on the window's own
 * timeline, which starts at the window start (zero for a source that is already running there, the late start of the source otherwise).
 */
export interface SeekedInput {
  sourceSec: number;
  offsetMs: number;
}

/**
 * The video filter chain that puts a source on the project timeline at a constant frame rate: the start offset and
 * the drift correction, then `finish` (the scaling for the proxy or for an export).
 *
 * With `seek` the input was opened in the middle of the source with `-ss` and `-noaccurate_seek` (the frames from the key frame on
 * come through with timestamps before zero), so the timestamps already count from the window start and the frame rate conversion
 * is told that the window's first slot is at zero: the last frame before it holds the slot, exactly as in a full read.
 */
export function videoTimelineFilter(source: Pick<ProjectSource, "rate" | "offsetMs">, fps: number, finish: string[], finishBeforeFps = false, seek?: SeekedInput): string {
  const offsetMs = seek ? seek.offsetMs : source.offsetMs;
  const seeked = seek !== undefined && seek.sourceSec > 0;
  // The start offset is split: whole frames become black frames in front, the remainder shifts the timestamps before
  // the frame rate conversion, which then rounds to the nearest frame. The start is therefore off by at most half a frame.
  const padFrames = Math.floor(offsetMs / frameMs(fps) + 1e-6);
  const remainderSec = Math.max(0, offsetMs - padFrames * frameMs(fps)) / 1000;
  const retime = `setpts=${seeked ? "PTS" : "(PTS-STARTPTS)"}/${source.rate.toFixed(9)}+${remainderSec.toFixed(6)}/TB`;
  const rate = seeked ? `fps=fps=${fps}:start_time=0` : `fps=${fps}`;
  const chain = finishBeforeFps ? [retime, ...finish, rate] : [retime, rate, ...finish];
  if (padFrames > 0) chain.push(`tpad=start_duration=${(padFrames / fps).toFixed(6)}:color=black`);
  chain.push("setsar=1", "format=yuv420p");
  return chain.join(",");
}

/**
 * The video filter that makes a constant-frame-rate proxy on the project timeline. The scaling runs before the frame
 * rate conversion: a screen recording is variable frame rate, and the conversion repeats frames, so scaling first
 * scales each source frame once instead of once per repeat.
 */
export function videoProxyFilter(source: Pick<ProjectSource, "rate" | "offsetMs">, fps: number): string {
  return videoTimelineFilter(source, fps, [`scale=-2:${PROXY_HEIGHT}:flags=bilinear`], true);
}

/**
 * How far a video proxy may end from the end of its source on the timeline, in frames: the start rounds to the nearest
 * frame, the frame rate conversion ends the last frame up to half a frame off, and the source's own duration (the
 * container's estimate for a variable-frame-rate recording) is itself good to about a frame.
 */
const VIDEO_END_TOLERANCE_FRAMES = 2;

/**
 * How far a conformed audio file may end from the project length, in video frames. The conform cuts it to the exact
 * sample, so the file is off by microseconds; a frame is the most an edit may be out of sync with the pictures, and a
 * file that differs by more is a real fault (wrong padding, a lost stretch), not rounding.
 */
const AUDIO_END_TOLERANCE_FRAMES = 1;

/** The mixed audio proxy is AAC, which pads its last frame: the encoder delay comes on top of one video frame. */
const MIX_ENCODER_DELAY_SEC = 0.05;

export interface ConformCheck {
  file: string;
  expectedSec: number;
  actualSec: number;
  inTolerance: boolean;
}

export function durationCheck(file: string, expectedSec: number, actualSec: number, toleranceSec: number): ConformCheck {
  return { file, expectedSec, actualSec, inTolerance: Math.abs(actualSec - expectedSec) <= toleranceSec };
}

/** The tolerance of the end of a conformed audio file against the project length. */
export function audioEndToleranceSec(fps: number): number {
  return AUDIO_END_TOLERANCE_FRAMES / fps;
}

/** The tolerance of the end of a video proxy against the end of its source on the timeline. */
export function videoEndToleranceSec(fps: number): number {
  return VIDEO_END_TOLERANCE_FRAMES / fps;
}

/**
 * Whether an output of an earlier run can be kept. A file that is there but fails its own duration check (made by an
 * older version, or by a run that was killed in a way the rename did not catch) is removed so that the retry rebuilds
 * it; keeping it would fail every retry with the same message.
 */
async function keepExisting(file: string, measure: () => Promise<number>, expectedSec: number, toleranceSec: number): Promise<boolean> {
  if (!(await exists(file))) return false;
  const actual = await measure().catch(() => Number.NaN);
  if (Math.abs(actual - expectedSec) <= toleranceSec) return true;
  await rm(file, { force: true });
  return false;
}

export interface ConformDeps {
  config: Config;
  store: ProjectStore;
  cpus: number;
}

/**
 * One pass over the conformed audio that writes the waveform peaks (the largest absolute sample of every 10 ms, one
 * unsigned byte) and the level track (RMS of every 20 ms in dBFS, one signed byte) that voice activity detection,
 * silence trimming and speaker switching read. The per-sample loop runs in a worker thread (analysis-worker.ts): on the
 * event loop it held every request for seconds per track. `leadMs` of silence goes in front: the track starts that far
 * into the project, and peaks and levels always cover the project timeline from 0.
 */
async function writeAnalysis(ctx: JobContext, deps: ConformDeps, flac: string, peaksOut: string, levelsOut: string, leadMs = 0): Promise<void> {
  const worker = startWorker("analysis-worker", { leadPeaks: Math.round((leadMs * PEAKS_PER_SECOND) / 1000), leadLevels: Math.round(leadMs / LEVEL_FRAME_MS) });
  try {
    const answer = new Promise<{ peaks: Uint8Array; levels: Int8Array }>((resolve, reject) => {
      worker.once("message", (message: { failed?: true; error?: string; code?: string; result?: { peaks: Uint8Array; levels: Int8Array } }) => {
        if (message.failed || !message.result) reject(workerError({ error: message.error ?? "analysis failed", ...(message.code === undefined ? {} : { code: message.code }) }));
        else resolve(message.result);
      });
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`analysis worker exited with code ${code}`)));
    });
    // a failed ffmpeg ends the worker before it answers: that rejection is the ffmpeg error's echo, not a second failure to report
    answer.catch(() => undefined);
    // the chunks are copied into buffers of their own and moved to the worker, never shared with the stream's pool
    const consume = (chunk: Buffer): void => {
      const own = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
      worker.postMessage({ chunk: own }, [own as ArrayBuffer]);
    };
    await runTool(ctx, deps.config.ffmpegPath, ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", flac, "-ac", "1", "-ar", String(CONFORM_SAMPLE_RATE), "-f", "s16le", "-"], { onStdout: consume });
    worker.postMessage({ end: true });
    const { peaks, levels } = await answer;
    await writeAtomic(peaksOut, peaks);
    await writeAtomic(levelsOut, levels);
  } finally {
    await worker.terminate();
  }
}

async function writeAtomic(file: string, data: Uint8Array | Int8Array): Promise<void> {
  const temp = `${file}.part`;
  await writeFile(temp, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  await rename(temp, file);
}

/**
 * Conform: puts every source on the shared timeline. Audio becomes a mono FLAC that starts at project time 0
 * (offset applied, drift corrected, padded to the project length); video becomes a 480p constant-frame-rate
 * proxy; one mixed audio proxy serves the browser player. Every step skips outputs that already exist, so a job
 * that was interrupted continues where it stopped.
 */
export function conformHandler(deps: ConformDeps) {
  return async (ctx: JobContext, job: JobRecord): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    const sid = job.sid;
    const dir = deps.store.dir(sid);
    await deps.store.update(sid, (project) => {
      project.conform = { status: "running", atMs: Date.now(), error: null, wallMs: null };
    });
    try {
      const project = await deps.store.require(sid);
      const projectSec = project.durationMs / 1000;
      const weights = project.sources.map((source) => source.mediaDurationSec * ((source.hasVideo ? 6 : 0) + (source.hasAudio ? 1 : 0)));
      const total = weights.reduce((sum, weight) => sum + weight, 0) + projectSec * 0.5 || 1;
      let doneWeight = 0;
      const checks: ConformCheck[] = [];

      for (const [index, source] of project.sources.entries()) {
        const local = await deps.store.localSource(sid, source.sourceKey, source.id);
        const weight = weights[index] ?? 0;
        const audioShare = source.hasAudio ? 1 / (source.hasVideo ? 7 : 1) : 0;
        const stageProgress = (fraction: number, share: number, base: number): void => ctx.progress((doneWeight + base * weight + fraction * share * weight) / total, `${source.participantName} ${source.kind}`);

        if (source.hasAudio) {
          const audioFile = path.join("conformed", `${source.id}.flac`);
          const peaksFile = path.join("peaks", `${source.id}.bin`);
          const levelsFile = path.join("levels", `${source.id}.bin`);
          const absolute = path.join(dir, audioFile);
          let rebuilt = false;
          if (!(await keepExisting(absolute, () => durationOf(deps.config.ffprobePath, absolute), projectSec, audioEndToleranceSec(project.fps)))) {
            rebuilt = true;
            await mkdir(path.dirname(absolute), { recursive: true });
            const temp = path.join(dir, "conformed", `${source.id}.part.flac`);
            await ffmpeg(
              ctx,
              { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: source.mediaDurationSec, onProgress: (fraction) => stageProgress(fraction, audioShare, 0) },
              ["-i", local, "-map", "0:a:0", "-vn", "-af", audioConformFilter(source, projectSec), "-ac", "1", "-ar", String(CONFORM_SAMPLE_RATE), "-c:a", "flac", "-compression_level", "5", "-threads", String(ctx.threads), temp],
            );
            await rename(temp, absolute);
          }
          const peaksAbsolute = path.join(dir, peaksFile);
          const levelsAbsolute = path.join(dir, levelsFile);
          if (rebuilt || !(await exists(peaksAbsolute)) || !(await exists(levelsAbsolute))) {
            await mkdir(path.dirname(peaksAbsolute), { recursive: true });
            await mkdir(path.dirname(levelsAbsolute), { recursive: true });
            await writeAnalysis(ctx, deps, absolute, peaksAbsolute, levelsAbsolute);
          }
          const actual = await durationOf(deps.config.ffprobePath, absolute);
          checks.push(durationCheck(audioFile, projectSec, actual, audioEndToleranceSec(project.fps)));
          await deps.store.update(sid, (draft) => {
            const target = draft.sources.find((candidate) => candidate.id === source.id);
            if (target) target.audio = { file: audioFile, peaks: peaksFile, levels: levelsFile };
          });
        }

        if (source.hasVideo) {
          const videoFile = path.join("proxies", `${source.id}.mp4`);
          const absolute = path.join(dir, videoFile);
          const expected = (source.offsetMs + source.timelineDurationMs) / 1000;
          if (!(await keepExisting(absolute, () => timelineEndOf(deps.config.ffprobePath, absolute), expected, videoEndToleranceSec(project.fps)))) {
            await mkdir(path.dirname(absolute), { recursive: true });
            const temp = path.join(dir, "proxies", `${source.id}.part.mp4`);
            await ffmpeg(
              ctx,
              { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: source.mediaDurationSec, onProgress: (fraction) => stageProgress(fraction, 1 - audioShare, audioShare) },
              [
                "-i", local, "-map", "0:v:0", "-an", "-vf", videoProxyFilter(source, project.fps),
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", String(project.fps), "-threads", String(ctx.threads),
                "-movflags", "+faststart", "-f", "mp4", temp,
              ],
            );
            await rename(temp, absolute);
          }
          const actual = await timelineEndOf(deps.config.ffprobePath, absolute);
          checks.push(durationCheck(videoFile, expected, actual, videoEndToleranceSec(project.fps)));
          await deps.store.update(sid, (draft) => {
            const target = draft.sources.find((candidate) => candidate.id === source.id);
            if (target) target.video = { file: videoFile, width: Math.round(((source.width ?? 16) / (source.height ?? 9)) * PROXY_HEIGHT / 2) * 2, height: PROXY_HEIGHT, fps: project.fps };
          });
        }
        doneWeight += weight;
      }

      const mix = await buildMix(ctx, deps, await deps.store.require(sid), dir, (fraction) => ctx.progress((doneWeight + fraction * projectSec * 0.5) / total, "mix"));
      if (mix) checks.push(mix);
      const late = checks.filter((check) => !check.inTolerance);
      if (late.length > 0) {
        throw new Error(`duration check failed: ${late.map((check) => `${check.file} expected ${check.expectedSec.toFixed(3)} s, got ${check.actualSec.toFixed(3)} s`).join("; ")}`);
      }
      const wallMs = Date.now() - startedAt;
      // the wait before the second participant arrives is cut once, on the first preparation, before the page is told it is done
      await autoTrimLeadIn(dir, await deps.store.require(sid));
      await deps.store.update(sid, (draft) => {
        draft.conform = { status: "done", atMs: Date.now(), error: null, wallMs };
      });
      return { wallMs, checks };
    } catch (error) {
      await deps.store.update(sid, (draft) => {
        draft.conform = { status: "failed", atMs: Date.now(), error: error instanceof Error ? error.message.slice(0, 300) : "conform failed", wallMs: null };
      }).catch((writeError: unknown) => console.error(`conform of ${sid}: the failure could not be written now (the job queue writes it again): ${writeError instanceof Error ? writeError.message : String(writeError)}`));
      throw error;
    }
  };
}

const MIX_SIGNATURE_FILE = path.join("proxies", "mix.sources");

/**
 * First line of the mix signature: names how the preview mix is made, so a mix made another way is stale (loudness v2: static gain to the target
 * loudness; balance 2: the reference level that picks the boosts counts the frames that carry signal only, `shared/mic-balance`).
 */
const MIX_RECIPE = `loudness v2 ${PREVIEW_TARGET_LUFS} balance 2`;

/** What the mixed audio proxy is made from: the recipe, the conformed tracks and the boost of each. A mix made from anything else is stale. */
function mixSignature(project: ProjectFile, boosts: Map<string, number>): string {
  const tracks = project.sources
    .filter((source) => source.audio !== null)
    .map((source) => `${source.audio?.file ?? ""} ${boosts.get(source.id) ?? 0}`)
    .sort();
  return [MIX_RECIPE, ...tracks].join("\n");
}

/**
 * Whether the preview mix of a prepared project was made from other tracks, other levels or another recipe than the project has
 * now (a mix from before the quiet microphones were lifted, or before the loudness target, has another or no signature). The page
 * offers to rebuild it; opening a project never starts a job by itself.
 */
export async function mixIsStale(project: ProjectFile, dir: string): Promise<boolean> {
  if (project.conform.status !== "done" || project.mixProxy === null) return false;
  if (!project.sources.some((source) => source.audio !== null)) return false;
  const { boosts } = await microphoneLevels(project, dir);
  const recorded = await readFile(path.join(dir, MIX_SIGNATURE_FILE), "utf8").catch(() => null);
  return recorded !== mixSignature(project, boosts);
}

/** The mix of the conformed tracks before the limiter: each lifted by its boost, then summed. Returns the graph lines and the output label. */
function mixGraph(inputs: ProjectSource[], boostOf: (source: ProjectSource) => number): { lines: string; label: string } {
  const lifted = inputs.map((source, index) => (boostOf(source) > 0 ? `[${index}:a]${boostFilter(boostOf(source))}[b${index}];` : "")).join("");
  const labels = inputs.map((source, index) => (boostOf(source) > 0 ? `[b${index}]` : `[${index}:a]`)).join("");
  return { lines: lifted, label: inputs.length === 1 ? `${labels}anull` : `${labels}amix=inputs=${inputs.length}:normalize=0:duration=longest` };
}

/** One mixed audio file for the browser player. Returns the duration check, or null when no source has audio. */
async function buildMix(ctx: JobContext, deps: ConformDeps, project: ProjectFile, dir: string, onProgress: (fraction: number) => void): Promise<ConformCheck | null> {
  const inputs = project.sources.filter((source) => source.audio !== null);
  if (inputs.length === 0) return null;
  const file = path.join("proxies", "mix.m4a");
  const absolute = path.join(dir, file);
  const projectSec = project.durationMs / 1000;
  const tolerance = 1 / project.fps + MIX_ENCODER_DELAY_SEC;
  // the mix is kept only when it was made from exactly these tracks: a file made before a late track arrived has the right length and
  // would otherwise be kept, so the participant of that track is missing from the preview
  const signatureFile = path.join(dir, MIX_SIGNATURE_FILE);
  const { boosts } = await microphoneLevels(project, dir);
  const boostOf = (source: ProjectSource): number => boosts.get(source.id) ?? 0;
  const signature = mixSignature(project, boosts);
  if ((await readFile(signatureFile, "utf8").catch(() => null)) !== signature) await rm(absolute, { force: true });
  if (!(await keepExisting(absolute, () => durationOf(deps.config.ffprobePath, absolute), projectSec, tolerance))) {
    await mkdir(path.dirname(absolute), { recursive: true });
    const temp = path.join(dir, "proxies", "mix.part.m4a");
    const args: string[] = [];
    for (const source of inputs) args.push("-i", path.join(dir, source.audio?.file ?? ""));
    const mix = mixGraph(inputs, boostOf);
    // Pass 1 measures the integrated loudness of the mix, pass 2 applies one static gain to the target and keeps the limiter.
    const measure = await runTool(ctx, deps.config.ffmpegPath, [
      "-nostdin", "-hide_banner", "-nostats", "-loglevel", "info", "-y", ...args,
      "-filter_complex", `${mix.lines}${mix.label},loudnorm=I=${PREVIEW_TARGET_LUFS}:TP=-1:LRA=11:print_format=json[out]`, "-map", "[out]", "-f", "null", "-",
    ]);
    const gainDb = previewGainDb(parseMeasuredLufs(measure.stderr));
    const gain = gainDb === 0 ? "" : `,volume=${gainDb}dB:precision=float`;
    const filter = `${mix.lines}${mix.label}${gain},alimiter=limit=0.95[out]`;
    await ffmpeg(ctx, { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: projectSec, onProgress }, [
      ...args, "-filter_complex", filter, "-map", "[out]", "-ac", "1", "-c:a", "aac", "-b:a", "96k", "-threads", String(ctx.threads), "-movflags", "+faststart", "-f", "mp4", temp,
    ]);
    await rename(temp, absolute);
    await writeFile(signatureFile, signature);
  }
  await deps.store.update(project.id, (draft) => {
    draft.mixProxy = file;
  });
  const actual = await durationOf(deps.config.ffprobePath, absolute);
  return durationCheck(file, projectSec, actual, tolerance);
}

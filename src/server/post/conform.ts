import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CONFORM_SAMPLE_RATE, LEVEL_FRAME_MS, PROXY_HEIGHT, frameMs, type JobRecord, type ProjectFile, type ProjectSource, type SourceAudio } from "../../shared/project.js";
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
 * The audio filter that puts a source on its stretch of the project timeline: gaps filled, drift correction, and exactly
 * the samples of `timelineDurationMs`. No delay and no padding: the file starts where the recording starts (its
 * `startMs` is the source's offset) and every consumer places it itself (S-1160: padding a 1 h track of the second take
 * with 1 h 50 min of silence was encoded, decoded and sent to the speech engine again and again). The length is counted
 * in samples, never in timestamps: a recording whose timestamps run ahead of or behind its samples (a dropped or
 * overlapping packet, which browsers produce now and then) still ends on its last sample. Trimming by timestamp
 * (`atrim=end`) let such a file run 50-60 ms long, which failed the duration check of the conform job.
 */
export function audioConformFilter(source: Pick<ProjectSource, "rate" | "driftApplied" | "timelineDurationMs">): string {
  const samples = Math.round((source.timelineDurationMs / 1000) * CONFORM_SAMPLE_RATE);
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
  chain.push(`apad=whole_len=${samples}`, `atrim=end_sample=${samples}`);
  return chain.join(",");
}

/**
 * The filter that turns a conformed track back into the whole project timeline in a graph: delayed to its start and
 * padded to `samples` (the project length, or the length of a window). Null for a file made before the conform stopped
 * padding (`startMs` absent): that file already is the whole timeline. `fromMs` is the project time the read starts at
 * (a window opened with `-ss`); `seekSec` says where to open the file for it. The rate is pinned first: `apad` and `atrim`
 * count samples, and a filter downstream that asks for another rate (`loudnorm` works at 192 kHz) could otherwise move
 * the resampler in front of them and change what they cut (seen as a lost excerpt in an export with crossfades).
 */
export function timelineAudio(audio: Pick<SourceAudio, "startMs">, fromMs: number, samples: number): { seekSec: number; filter: string | null } {
  if (audio.startMs === undefined) return { seekSec: fromMs / 1000, filter: null };
  const delayMs = Math.max(0, audio.startMs - fromMs);
  return {
    seekSec: Math.max(0, fromMs - audio.startMs) / 1000,
    filter: `aformat=sample_rates=${CONFORM_SAMPLE_RATE},${delayMs > 0 ? `adelay=${delayMs.toFixed(3)}ms:all=1,` : ""}apad=whole_len=${samples},atrim=end_sample=${samples}`,
  };
}

/** Samples of `ms` at the conform rate (the project length of a mix, the length of a window). */
export const conformSamples = (ms: number): number => Math.round((ms / 1000) * CONFORM_SAMPLE_RATE);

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
export function videoTimelineFilter(source: Pick<ProjectSource, "rate" | "offsetMs">, fps: number, finish: string[], finishBeforeFps = false, seek?: SeekedInput, front: "pad" | "skip" = "pad"): string {
  const offsetMs = seek ? seek.offsetMs : source.offsetMs;
  const seeked = seek !== undefined && seek.sourceSec > 0;
  // The start offset is split: whole frames become black frames in front, the remainder shifts the timestamps before
  // the frame rate conversion, which then rounds to the nearest frame. The start is therefore off by at most half a frame.
  // A proxy skips the black frames (`front: "skip"`): its time 0 is project time `proxyStartMs` instead.
  const padFrames = Math.floor(offsetMs / frameMs(fps) + 1e-6);
  const remainderSec = Math.max(0, offsetMs - padFrames * frameMs(fps)) / 1000;
  const retime = `setpts=${seeked ? "PTS" : "(PTS-STARTPTS)"}/${source.rate.toFixed(9)}+${remainderSec.toFixed(6)}/TB`;
  const rate = seeked ? `fps=fps=${fps}:start_time=0` : `fps=${fps}`;
  const chain = finishBeforeFps ? [retime, ...finish, rate] : [retime, rate, ...finish];
  if (padFrames > 0 && front === "pad") chain.push(`tpad=start_duration=${(padFrames / fps).toFixed(6)}:color=black`);
  chain.push("setsar=1", "format=yuv420p");
  return chain.join(",");
}

/** Project time (ms) of a proxy's time 0: the whole frames of the source's offset (the black frames a timeline read puts in front). */
export function proxyStartMs(source: Pick<ProjectSource, "offsetMs">, fps: number): number {
  return Math.round(Math.floor(source.offsetMs / frameMs(fps) + 1e-6) * frameMs(fps) * 1000) / 1000;
}

/**
 * Frame rate of the editing proxies: a talking head reads fine at 24 fps and a shared screen at 15; fewer frames to scale
 * and encode than the 30 fps of the export (S-1160: the 3600x2338 screen proxies were the longest stage of the conform).
 */
export const proxyFps = (source: Pick<ProjectSource, "kind">): number => (source.kind === "screen" ? 15 : 24);

/**
 * The video filter that makes a constant-frame-rate proxy from the source's first frame (no black frames in front; the
 * proxy starts at project time `proxyStartMs`). The scaling runs before the frame rate conversion: a screen recording is
 * variable frame rate, and the conversion repeats frames, so scaling first scales each source frame once instead of
 * once per repeat.
 */
export function videoProxyFilter(source: Pick<ProjectSource, "rate" | "offsetMs">, fps: number): string {
  return videoTimelineFilter(source, fps, [`scale=-2:${PROXY_HEIGHT}:flags=bilinear`], true, undefined, "skip");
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
 * event loop it held every request for seconds per track. With `placement` the file is a track that starts `startMs`
 * into a project of `projectMs`: peaks and levels still cover the whole project timeline from 0, placed to the sample as
 * the pass over a track padded to the timeline placed them (whole level frames of silence in front, the rest of the
 * offset as real silence in the decode, silence after the track to the project end). Without it the file is the whole timeline.
 */
async function writeAnalysis(ctx: JobContext, deps: ConformDeps, flac: string, peaksOut: string, levelsOut: string, placement: { startMs: number; projectMs: number } | null): Promise<void> {
  const leadLevels = placement ? Math.floor(placement.startMs / LEVEL_FRAME_MS + 1e-9) : 0;
  const restMs = placement ? placement.startMs - leadLevels * LEVEL_FRAME_MS : 0;
  const worker = startWorker("analysis-worker", placement ? { leadLevels, totalSamples: conformSamples(placement.projectMs) } : null);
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
    const delay = restMs > 0 ? ["-af", `adelay=${restMs.toFixed(3)}ms:all=1`] : [];
    await runTool(ctx, deps.config.ffmpegPath, ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", flac, ...delay, "-ac", "1", "-ar", String(CONFORM_SAMPLE_RATE), "-f", "s16le", "-"], { onStdout: consume });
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
 * A conformed track of an earlier conform that padded it to the whole timeline, still as long as the project: kept as it is (its `startMs`
 * stays absent, so consumers read it as the whole timeline). Re-preparing an older project therefore does not re-encode its audio.
 */
async function keepPaddedAudio(source: ProjectSource, absolute: string, projectSec: number, fps: number, ffprobePath: string): Promise<boolean> {
  if (!source.audio || source.audio.startMs !== undefined || !(await exists(absolute))) return false;
  const actual = await durationOf(ffprobePath, absolute).catch(() => Number.NaN);
  return Math.abs(actual - projectSec) <= audioEndToleranceSec(fps);
}

/**
 * Conform, the audio stage: puts every microphone (and the sound of a shared screen) on the shared timeline as a mono FLAC
 * of the recording only (drift corrected, `startMs` = its offset, no padding), writes its peaks and levels over the whole
 * timeline, and mixes the preview sound for the browser player. The video proxies are their own job (`proxiesHandler`):
 * the transcript needs only this stage and starts as soon as it ends. Every step skips outputs that already exist, so a
 * job that was interrupted continues where it stopped.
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
      const audible = project.sources.filter((source) => source.hasAudio);
      const total = audible.reduce((sum, source) => sum + source.mediaDurationSec, 0) + projectSec * 0.1 || 1;
      let doneWeight = 0;
      const checks: ConformCheck[] = [];

      for (const source of audible) {
        const local = await deps.store.localSource(sid, source.sourceKey, source.id);
        const audioFile = path.join("conformed", `${source.id}.flac`);
        const peaksFile = path.join("peaks", `${source.id}.bin`);
        const levelsFile = path.join("levels", `${source.id}.bin`);
        const absolute = path.join(dir, audioFile);
        const padded = await keepPaddedAudio(source, absolute, projectSec, project.fps, deps.config.ffprobePath);
        const expectedSec = padded ? projectSec : source.timelineDurationMs / 1000;
        let rebuilt = false;
        if (!padded && !(await keepExisting(absolute, () => durationOf(deps.config.ffprobePath, absolute), expectedSec, audioEndToleranceSec(project.fps)))) {
          rebuilt = true;
          await mkdir(path.dirname(absolute), { recursive: true });
          // a name of this process: an ffmpeg of a killed collector may still be writing the previous attempt's file for a moment
          const temp = path.join(dir, "conformed", `${source.id}.part-${process.pid}.flac`);
          await ffmpeg(
            ctx,
            { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: source.mediaDurationSec, onProgress: (fraction) => ctx.progress((doneWeight + fraction * source.mediaDurationSec) / total, `${source.participantName} ${source.kind}`) },
            ["-i", local, "-map", "0:a:0", "-vn", "-af", audioConformFilter(source), "-ac", "1", "-ar", String(CONFORM_SAMPLE_RATE), "-c:a", "flac", "-compression_level", "5", "-threads", String(ctx.threads), temp],
          );
          await rename(temp, absolute);
        }
        const peaksAbsolute = path.join(dir, peaksFile);
        const levelsAbsolute = path.join(dir, levelsFile);
        if (rebuilt || !(await exists(peaksAbsolute)) || !(await exists(levelsAbsolute))) {
          await mkdir(path.dirname(peaksAbsolute), { recursive: true });
          await mkdir(path.dirname(levelsAbsolute), { recursive: true });
          await writeAnalysis(ctx, deps, absolute, peaksAbsolute, levelsAbsolute, padded ? null : { startMs: source.offsetMs, projectMs: project.durationMs });
        }
        const actual = await durationOf(deps.config.ffprobePath, absolute);
        checks.push(durationCheck(audioFile, expectedSec, actual, audioEndToleranceSec(project.fps)));
        await deps.store.update(sid, (draft) => {
          const target = draft.sources.find((candidate) => candidate.id === source.id);
          if (target) target.audio = { file: audioFile, ...(padded ? {} : { startMs: source.offsetMs }), peaks: peaksFile, levels: levelsFile };
        });
        doneWeight += source.mediaDurationSec;
      }

      const mix = await buildMix(ctx, deps, await deps.store.require(sid), dir, (fraction) => ctx.progress((doneWeight + fraction * projectSec * 0.1) / total, "mix"));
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

/**
 * x264 settings of the editing proxies (the export reads the originals), a key frame a second for seeking. Decoding the source dominates
 * the time: on 480p `veryfast` costs a few percent over `ultrafast` and makes a file a third of the size (S-1160 proof: 120 s of a camera,
 * 5.4 s and 17.0 MB `ultrafast`, 6.0 s and 4.8 MB `veryfast`), which the browser streams three at a time. `fastdecode` keeps the seeking
 * player light.
 */
const proxyEncodeArgs = (fps: number, threads: number): string[] => ["-c:v", "libx264", "-preset", "veryfast", "-tune", "fastdecode", "-crf", "26", "-g", String(fps), "-threads", String(threads)];

/**
 * Proxies, the video stage: every camera, screen and studio recording as a 480p constant-frame-rate H.264 proxy of the
 * recording only (no black frames in front: `startMs` says where it starts on the timeline), at `proxyFps`. It runs after
 * the audio stage and beside the transcript, so nobody waits for it to read or hear the episode. A proxy of an earlier
 * conform (black frames from project time 0, `startMs` absent) that still checks out is kept as it is.
 */
export function proxiesHandler(deps: ConformDeps) {
  return async (ctx: JobContext, job: JobRecord): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    const sid = job.sid;
    const dir = deps.store.dir(sid);
    await deps.store.update(sid, (project) => {
      project.proxies = { status: "running", atMs: Date.now(), error: null, wallMs: null };
    });
    try {
      const project = await deps.store.require(sid);
      const pictures = project.sources.filter((source) => source.hasVideo);
      const total = pictures.reduce((sum, source) => sum + source.mediaDurationSec, 0) || 1;
      let doneWeight = 0;
      const checks: ConformCheck[] = [];
      for (const source of pictures) {
        const local = await deps.store.localSource(sid, source.sourceKey, source.id);
        const videoFile = path.join("proxies", `${source.id}.mp4`);
        const absolute = path.join(dir, videoFile);
        const end = (source.offsetMs + source.timelineDurationMs) / 1000;
        const legacy = source.video !== null && source.video.startMs === undefined && (await exists(absolute));
        const keptLegacy = legacy && Math.abs((await timelineEndOf(deps.config.ffprobePath, absolute).catch(() => Number.NaN)) - end) <= videoEndToleranceSec(source.video?.fps ?? project.fps);
        const fps = keptLegacy ? (source.video?.fps ?? project.fps) : proxyFps(source);
        const startMs = keptLegacy ? 0 : proxyStartMs(source, fps);
        const expected = end - startMs / 1000;
        if (!keptLegacy && !(await keepExisting(absolute, () => timelineEndOf(deps.config.ffprobePath, absolute), expected, videoEndToleranceSec(fps)))) {
          await mkdir(path.dirname(absolute), { recursive: true });
          const temp = path.join(dir, "proxies", `${source.id}.part-${process.pid}.mp4`);
          await ffmpeg(
            ctx,
            { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: source.mediaDurationSec, onProgress: (fraction) => ctx.progress((doneWeight + fraction * source.mediaDurationSec) / total, `${source.participantName} ${source.kind}`) },
            ["-i", local, "-map", "0:v:0", "-an", "-vf", videoProxyFilter(source, fps), ...proxyEncodeArgs(fps, ctx.threads), "-movflags", "+faststart", "-f", "mp4", temp],
          );
          await rename(temp, absolute);
        }
        const actual = await timelineEndOf(deps.config.ffprobePath, absolute);
        checks.push(durationCheck(videoFile, expected, actual, videoEndToleranceSec(fps)));
        await deps.store.update(sid, (draft) => {
          const target = draft.sources.find((candidate) => candidate.id === source.id);
          if (target) target.video = { file: videoFile, ...(keptLegacy ? {} : { startMs }), width: Math.round(((source.width ?? 16) / (source.height ?? 9)) * PROXY_HEIGHT / 2) * 2, height: PROXY_HEIGHT, fps };
        });
        doneWeight += source.mediaDurationSec;
      }
      const late = checks.filter((check) => !check.inTolerance);
      if (late.length > 0) {
        throw new Error(`duration check failed: ${late.map((check) => `${check.file} expected ${check.expectedSec.toFixed(3)} s, got ${check.actualSec.toFixed(3)} s`).join("; ")}`);
      }
      const wallMs = Date.now() - startedAt;
      await deps.store.update(sid, (draft) => {
        draft.proxies = { status: "done", atMs: Date.now(), error: null, wallMs };
      });
      return { wallMs, checks };
    } catch (error) {
      await deps.store.update(sid, (draft) => {
        draft.proxies = { status: "failed", atMs: Date.now(), error: error instanceof Error ? error.message.slice(0, 300) : "proxies failed", wallMs: null };
      }).catch((writeError: unknown) => console.error(`proxies of ${sid}: the failure could not be written now (the job queue writes it again): ${writeError instanceof Error ? writeError.message : String(writeError)}`));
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

/**
 * What the mixed audio proxy is made from: the recipe, the conformed tracks with where they start, and the boost of each. A mix made from
 * anything else is stale. A track of an older conform (padded, no `startMs`) adds nothing for its start, so the mixes of projects prepared
 * before stay current.
 */
function mixSignature(project: ProjectFile, boosts: Map<string, number>): string {
  const tracks = project.sources
    .filter((source) => source.audio !== null)
    .map((source) => `${source.audio?.file ?? ""}${source.audio?.startMs === undefined ? "" : `@${source.audio.startMs}`} ${boosts.get(source.id) ?? 0}`)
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

/**
 * The mix of the conformed tracks before the limiter: each placed on the project timeline (`timelineAudio`) and lifted by its boost, then
 * summed. Returns the graph lines and the output label.
 */
function mixGraph(inputs: ProjectSource[], boostOf: (source: ProjectSource) => number, samples: number): { lines: string; label: string } {
  const chains = inputs.map((source) => [source.audio ? timelineAudio(source.audio, 0, samples).filter : null, boostOf(source) > 0 ? boostFilter(boostOf(source)) : null].filter((part): part is string => part !== null).join(","));
  const lines = chains.map((chain, index) => (chain === "" ? "" : `[${index}:a]${chain}[b${index}];`)).join("");
  const labels = chains.map((chain, index) => (chain === "" ? `[${index}:a]` : `[b${index}]`)).join("");
  return { lines, label: inputs.length === 1 ? `${labels}anull` : `${labels}amix=inputs=${inputs.length}:normalize=0:duration=longest` };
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
    const temp = path.join(dir, "proxies", `mix.part-${process.pid}.m4a`);
    const args: string[] = [];
    for (const source of inputs) args.push("-i", path.join(dir, source.audio?.file ?? ""));
    const mix = mixGraph(inputs, boostOf, conformSamples(project.durationMs));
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

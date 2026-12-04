// The full edit of an approved short (job kind `short-studio-render`, docs/shorts.md "The full edit"): SyncRecord's own code makes one
// picture-and-sound file per segment (the layout engine for the 9:16 picture, the audio program with its loudness, no captions, no
// effects), writes the hand-off JSON, and hands the job directory to the renderer, a command named by STUDIO_RENDER_COMMAND. The renderer
// (the Remotion composition with the 3D card, in the SyncHQStudio repository) is never imported here: this package stays MIT and complete
// without it. The finished MP4 lands among the project's exports.
//
// Worker protocol (the command is `<argv...> check` and `<argv...> run <job directory>`):
//   check  exits 0 when the worker can render (bundle and browser present); anything else means the worker is absent.
//   run    reads <job>/handoff.json and <job>/media/*, writes <job>/out/short.mp4, prints one JSON object per line on stdout
//          ({"progress": 0..1, "stage": "..."}) and anything else on stderr. Exit 0 = written, 2 = the hand-off or media is invalid,
//          1 = the render failed. Killed by a signal = the worker died.

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { END_CARD_MS } from "../../shared/effects.js";
import type { Range } from "../../shared/edl.js";
import type { JobRecord, ProjectFile, ProjectSource } from "../../shared/project.js";
import type { Background } from "../../shared/layout.js";
import type { TranscriptFile } from "../../shared/transcript.js";
import { readClips } from "./api-publish.js";
import { readEdl } from "./edl-store.js";
import { CanceledError, ffmpeg, runTool, ToolError, type ToolOptions } from "./exec.js";
import { addExport } from "./exports.js";
import { dropAfterExport } from "./retention.js";
import { JobFailure, type JobContext } from "./jobs.js";
import { cardsOf } from "./layout-plan.js";
import { layoutVideoGraph } from "./render-layout.js";
import { audioProgramGraph, audioProgramInputs, inputArgs, loudnormFilter, measureLoudness, programScenes, type Loudness, type Measured, type RenderDeps, type RenderInput } from "./render.js";
import { readScenes } from "./scenes-store.js";
import { buildHandoff, segmentMediaFile, storedOptionsOf, studioOptions, studioSegments, STUDIO_CANVAS, STUDIO_FPS } from "./studio-handoff.js";
import { TRANSCRIPT_FILE } from "./transcribe.js";

/** The job directory is `<project>/studio/<job id>`; the renderer reads and writes only inside it. */
export const STUDIO_DIR = "studio";
/** Where the renderer puts the finished file, relative to the job directory. */
export const STUDIO_OUTPUT = "out/short.mp4";
/** How long the worker has to answer `check`. */
const CHECK_TIMEOUT_MS = 30_000;
/** Intermediate pictures: visually lossless, because the renderer encodes them again. */
const MEDIA_CRF = "14";

const sec = (ms: number): string => (ms / 1000).toFixed(6);

/** True when the program the command names can be found (a path that is executable, or a name on PATH). A wrapper that cannot start is caught by `check`. */
export function commandExists(command: string): boolean {
  const candidates = command.includes("/") ? [command] : (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
  return candidates.some((file) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Runs a tool with a time limit: past it the process group is stopped and the job fails with the reason `timeout`. */
async function runLimited(ctx: JobContext, limitMs: number, cmd: string, args: string[], options: ToolOptions = {}): Promise<string> {
  const limit = new AbortController();
  const forward = (): void => limit.abort();
  if (ctx.signal.aborted) limit.abort();
  else ctx.signal.addEventListener("abort", forward, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    limit.abort();
  }, limitMs);
  try {
    return (await runTool({ ...ctx, signal: limit.signal }, cmd, args, options)).stdout;
  } catch (error) {
    if (timedOut && error instanceof CanceledError) throw new JobFailure("timeout", `the renderer did not finish in ${Math.round(limitMs / 60_000)} min and was stopped`);
    throw error;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", forward);
  }
}

/** The class of a worker that ended badly: not found (127, 126 or not started), the hand-off refused (2), killed by a signal, or a failed render. */
export function workerFailure(error: ToolError): JobFailure {
  const stderr = error.stderr.trim().split("\n").slice(-4).join(" | ");
  const detail = stderr === "" ? "" : `: ${stderr}`;
  if (error.signal === null && (error.code === null || error.code === 126 || error.code === 127)) return new JobFailure("worker_absent", `the renderer cannot be started (${error.message})`);
  // a wrapper script reports a signal as 128 + the number (137 = SIGKILL, 143 = SIGTERM)
  if (error.signal === null && (error.code === 137 || error.code === 143)) return new JobFailure("worker_died", `the renderer was stopped by a signal (exit ${error.code})${detail}`);
  if (error.signal !== null) return new JobFailure("worker_died", `the renderer was stopped by ${error.signal}${error.signal === "SIGKILL" ? " (usually the system ran out of memory)" : ""}${detail}`);
  if (error.code === 75) return new JobFailure("worker_busy", `the renderer is busy with another render${detail}`);
  if (error.code === 2) return new JobFailure("invalid_handoff", `the renderer refused the hand-off${detail}`);
  return new JobFailure("render_failed", `the render failed (exit ${error.code})${detail}`);
}

/** Reads progress lines of the worker (`{"progress": 0.4, "stage": "render"}`); every other line is noise and ignored. */
export function progressReader(onProgress: (fraction: number, stage?: string) => void): (chunk: Buffer) => void {
  let pending = "";
  return (chunk) => {
    pending += chunk.toString("utf8");
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
      if (!line.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(line) as { progress?: unknown; stage?: unknown };
        if (typeof parsed.progress === "number" && Number.isFinite(parsed.progress)) onProgress(Math.max(0, Math.min(1, parsed.progress)), typeof parsed.stage === "string" ? parsed.stage : undefined);
      } catch {
        // a half line from a tool that prints its own text
      }
    }
  };
}

export function studioRenderHandler(deps: RenderDeps) {
  return async (ctx: JobContext, job: JobRecord): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    const studio = deps.config.post.studio;
    if (!studio) throw new JobFailure("not_configured", "the studio render is not set up on this server (STUDIO_RENDER_COMMAND)");
    const [command, ...commandArgs] = studio.command as [string, ...string[]];
    const project = await deps.store.require(job.sid);
    const dir = deps.store.dir(job.sid);
    const clipId = String(job.params.clip ?? "");
    const clip = (await readClips(dir)).clips.find((item) => item.id === clipId);
    if (!clip) throw new JobFailure("clip_not_found", "this short is no longer in the approved list");
    if (!project.sources.some((source) => source.hasVideo && source.width !== null)) throw new JobFailure("no_picture", "the full edit needs a picture: this project has audio only");
    const audioSources = project.sources.filter((source) => source.audio !== null);
    if (audioSources.length === 0) throw new JobFailure("no_audio", "no conformed audio: prepare the recordings first");

    // 1. the worker first: minutes of media work are not spent on a renderer that is not there
    ctx.progress(0.005, "check");
    if (!commandExists(command)) throw new JobFailure("worker_absent", `the renderer is not installed: ${command} was not found`);
    try {
      await runLimited(ctx, CHECK_TIMEOUT_MS, command, [...commandArgs, "check"]);
    } catch (error) {
      if (error instanceof ToolError) throw new JobFailure("worker_absent", `the renderer is not ready: ${error.message}`);
      if (error instanceof JobFailure) throw new JobFailure("worker_absent", "the renderer did not answer");
      throw error;
    }

    // 2. what the short is: its excerpts after the episode edit, on the frame grid of the composition
    const edl = await readEdl(dir);
    const kept = studioSegments(clip, edl, project.durationMs);
    const transcript = await readFile(path.join(dir, TRANSCRIPT_FILE), "utf8").then((text) => JSON.parse(text) as TranscriptFile, () => null);
    const options = studioOptions(clip, storedOptionsOf(clip), typeof job.params.card3d === "boolean" ? job.params.card3d : undefined);
    const handoff = buildHandoff({ clip, kept, words: transcript?.words ?? [], options, brand: studio.brand });

    const jobDir = path.join(dir, STUDIO_DIR, job.id);
    await rm(jobDir, { recursive: true, force: true });
    await mkdir(path.join(jobDir, "media"), { recursive: true });
    await mkdir(path.join(jobDir, "out"), { recursive: true });
    const cleanDir = path.join(dir, "tmp", `${job.id}-studio`);
    try {
      // 3. the media: the audio program measured once over the whole short, so every segment gets the same gain
      const target: Loudness = { lufs: deps.config.post.loudnessLufs, truePeakDb: deps.config.post.truePeakDb };
      const base = await audioProgramInputs(project, dir, audioSources, null, cleanDir);
      ctx.progress(0.01, "loudness");
      const whole = audioProgramGraph(audioSources.length, kept, project.durationMs, undefined, base.wired);
      let measured: Measured | null = await measureLoudness(ctx, deps, dir, base.inputs, whole.graph, whole.label, target);
      // a silent program has nothing to normalise (loudnorm measures -inf and refuses it)
      if (!(Number(measured.input_i) > -70)) measured = null;
      const mediaStarted = Date.now();
      for (const [index, segment] of kept.entries()) {
        await cutSegment(ctx, deps, { project, dir, job, segment, index, count: kept.length, measured, target, wired: base.wired, audioInputs: base.inputs, audioSources, jobDir });
      }
      const mediaMs = Date.now() - mediaStarted;
      await writeFile(path.join(jobDir, "handoff.json"), JSON.stringify(handoff, null, 2));

      // 4. the renderer
      ctx.progress(0.3, "studio render");
      const workerStarted = Date.now();
      const onStdout = progressReader((fraction, stage) => ctx.progress(0.3 + 0.67 * fraction, stage === undefined ? "studio render" : `studio ${stage}`));
      try {
        await runLimited(ctx, studio.timeoutMs, command, [...commandArgs, "run", jobDir], { onStdout });
      } catch (error) {
        if (error instanceof ToolError) throw workerFailure(error);
        throw error;
      }
      const workerMs = Date.now() - workerStarted;

      // 5. the result: a real MP4 of the composition's size, then among the exports like any other
      const produced = path.join(jobDir, STUDIO_OUTPUT);
      const info = await stat(produced).catch(() => null);
      if (!info || info.size === 0) throw new JobFailure("no_output", "the renderer reported success but wrote no file");
      const probe = JSON.parse(await runLimited(ctx, CHECK_TIMEOUT_MS, deps.config.ffprobePath, ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", produced]).catch(() => "{}")) as { streams?: { codec_type?: string; width?: number; height?: number }[]; format?: { duration?: string } };
      const picture = probe.streams?.find((stream) => stream.codec_type === "video");
      const durationSec = Number(probe.format?.duration);
      if (!picture || picture.width !== STUDIO_CANVAS.width || picture.height !== STUDIO_CANVAS.height || !(durationSec > 0)) throw new JobFailure("no_output", "the renderer's file is not a 1080x1920 video");
      const outDir = path.join(dir, "exports", job.id);
      await mkdir(outDir, { recursive: true });
      const file = path.join("exports", job.id, `export-studio-short-${clip.id}.mp4`);
      await rename(produced, path.join(dir, file));
      await addExport(dir, { id: job.id, preset: "studio-short", file, bytes: info.size, durationMs: Math.round(durationSec * 1000), createdAtMs: Date.now(), loudnessLufs: measured ? target.lufs : null, edlRev: edl.rev, clip: clip.id });
      await dropAfterExport(deps.store, job.sid, deps.config.post.retention, clip.id);
      const keptMs = kept.reduce((sum, range) => sum + (range.e - range.s), 0);
      return { file, bytes: info.size, durationMs: Math.round(durationSec * 1000), keptMs, endCardMs: handoff.effects.endCard ? END_CARD_MS : 0, segments: kept.length, card3d: handoff.card3d, mediaMs, workerMs, wallMs: Date.now() - startedAt };
    } finally {
      await rm(jobDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      await rm(cleanDir, { recursive: true, force: true });
    }
  };
}

interface Cut {
  project: ProjectFile;
  dir: string;
  job: JobRecord;
  segment: Range;
  index: number;
  count: number;
  measured: Measured | null;
  target: Loudness;
  wired: { lines: string[]; labels: string[] } | undefined;
  audioInputs: RenderInput[];
  audioSources: ProjectSource[];
  jobDir: string;
}

/**
 * One segment as a file: the layout engine's 9:16 picture at the output size, the audio program of the excerpt with the loudness gain of the
 * whole short, 30 fps. The recordings are only read. The AAC priming is taken out as the export does, so sound and picture line up.
 */
async function cutSegment(ctx: JobContext, deps: RenderDeps, cut: Cut): Promise<void> {
  const { project, dir, job, segment, index } = cut;
  const kept = [segment];
  const lengthMs = segment.e - segment.s;
  const audio = audioProgramGraph(cut.audioSources.length, kept, project.durationMs, undefined, cut.wired);
  const inputs: RenderInput[] = [...cut.audioInputs];
  const scenes = await programScenes(project, dir, kept, undefined, true);
  const used = new Set(scenes.flatMap((scene) => scene.sources));
  const videoInputs: { source: ProjectSource; input: number }[] = [];
  for (const source of project.sources.filter((item) => item.hasVideo && used.has(item.id))) {
    inputs.push({ file: await deps.store.localSource(job.sid, source.sourceKey, source.id) });
    videoInputs.push({ source, input: inputs.length - 1 });
  }
  const saved = await readScenes(dir);
  // the same background rule as the vertical export: a blurred picture of the featured source until the host chose another
  const background: Background = saved.rev === 0 ? { kind: "blur", sigma: 40 } : saved.background;
  const video = layoutVideoGraph({ inputs: videoInputs, cards: cardsOf(project).filter((card) => used.has(card.id)).map((card) => ({ id: card.id, name: card.name })), canvas: STUDIO_CANVAS, fps: STUDIO_FPS, scenes, kept, totalMs: project.durationMs, background });
  const gain = cut.measured ? loudnormFilter(cut.target, cut.measured) : "anull";
  const graph = `${audio.graph};\n${audio.label}${gain},atrim=start_sample=1024,asetpts=PTS-STARTPTS,apad=pad_len=1024[aout];\n${video.graph}`;
  const script = path.join(dir, "tmp", `${job.id}-studio-${index}.txt`);
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(script, graph);
  const target = path.join(cut.jobDir, "media", segmentMediaFile(index));
  const args = [
    "-map", video.label, "-map", "[aout]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", MEDIA_CRF, "-pix_fmt", "yuv420p", "-r", String(STUDIO_FPS), "-g", String(STUDIO_FPS), "-bf", "2",
    "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart+negative_cts_offsets", "-use_editlist", "0", "-threads", String(ctx.threads), "-t", sec(lengthMs), "-f", "mp4", target,
  ];
  try {
    await ffmpeg(ctx, { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: lengthMs / 1000, onProgress: (fraction) => ctx.progress(0.03 + (0.27 * (index + fraction)) / cut.count, "studio media") }, [...inputArgs(inputs), "-filter_complex_script", script, ...args]);
  } catch (error) {
    if (error instanceof ToolError) throw new JobFailure("media_failed", `the picture and sound of excerpt ${index + 1} could not be made: ${error.message}`);
    throw error;
  } finally {
    await rm(script, { force: true });
  }
}

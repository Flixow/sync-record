// The rough cut of a short: ffmpeg cuts the excerpts the model chose out of the editing proxies (480p picture, the mixed audio)
// and joins them in the order of the short into one small vertical file, so the host can watch what the model made before
// anything is polished. No captions, no loudness pass, no export record: it is a preview, and the file lives in `previews/`
// next to the project. The final render of an approved short (with captions, the real size and loudness) is the `render` job
// with the same `segments` (src/server/post/render.ts).

import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Background } from "../../shared/layout.js";
import { parseSegments, segmentsAfterEdl, segmentsLengthMs, snapSegments } from "../../shared/segments.js";
import { mediaStartMs, type JobRecord, type ProjectSource } from "../../shared/project.js";
import { readEdl } from "./edl-store.js";
import { ffmpeg } from "./exec.js";
import type { JobContext } from "./jobs.js";
import { cardsOf } from "./layout-plan.js";
import { layoutVideoGraph } from "./render-layout.js";
import { audioProgramGraph, programScenes, type RenderDeps } from "./render.js";
import { readScenes } from "./scenes-store.js";

/** The picture of a rough cut: vertical, small. */
export const PREVIEW_CANVAS = { width: 540, height: 960 } as const;
export const PREVIEW_DIR = "previews";
const CLIP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const sec = (ms: number): string => (ms / 1000).toFixed(6);

/** Path of the rough cut of a short, relative to the project directory. */
export const previewFile = (clipId: string, picture: boolean): string => path.join(PREVIEW_DIR, `${clipId}.${picture ? "mp4" : "m4a"}`);

export function shortPreviewHandler(deps: RenderDeps) {
  return async (ctx: JobContext, job: JobRecord): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    const project = await deps.store.require(job.sid);
    const dir = deps.store.dir(job.sid);
    const clipId = String(job.params.clip ?? "");
    if (!CLIP_ID.test(clipId)) throw new Error("invalid clip id");
    if (!project.mixProxy) throw new Error("no mixed audio: prepare the recordings first");
    const kept = snapSegments(segmentsAfterEdl(parseSegments(job.params.segments, project.durationMs), await readEdl(dir)), project.fps);
    if (kept.length === 0) throw new Error("everything is removed");
    const keptMs = segmentsLengthMs(kept);

    const audio = audioProgramGraph(1, kept, project.durationMs);
    const pictureSources = project.sources.filter((source) => source.hasVideo && source.width !== null && source.height !== null);
    const picture = pictureSources.length > 0;
    let graph = audio.graph;
    const inputs: string[] = ["-i", path.join(dir, project.mixProxy)];
    let args: string[];
    if (picture) {
      const scenes = await programScenes(project, dir, kept, undefined, true);
      const used = new Set(scenes.flatMap((scene) => scene.sources));
      const cards = cardsOf(project).filter((card) => used.has(card.id));
      const videoInputs: { source: ProjectSource; input: number }[] = [];
      let next = 1;
      for (const source of pictureSources.filter((item) => used.has(item.id))) {
        if (!source.video) throw new Error("the editing pictures are gone: prepare the recordings again");
        inputs.push("-i", path.join(dir, source.video.file));
        // a proxy lies on the project timeline from its `startMs` (0 for a proxy of an older conform, black from project time 0), already drift
        // corrected, at its own size: the layout puts it there as it puts a late camera
        videoInputs.push({ source: { ...source, offsetMs: mediaStartMs(source.video), rate: 1, width: source.video.width, height: source.video.height }, input: next++ });
      }
      const saved = await readScenes(dir);
      const background: Background = saved.rev === 0 ? { kind: "blur", sigma: 40 } : saved.background;
      const video = layoutVideoGraph({ inputs: videoInputs, cards: cards.map((card) => ({ id: card.id, name: card.name })), canvas: PREVIEW_CANVAS, fps: project.fps, scenes, kept, totalMs: project.durationMs, background });
      graph += `;\n${video.graph}`;
      graph += `;\n${audio.label}anull[aout]`;
      args = ["-map", video.label, "-map", "[aout]", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-g", String(project.fps), "-bf", "0", "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-movflags", "+faststart", "-t", sec(keptMs), "-threads", String(ctx.threads), "-f", "mp4"];
    } else {
      graph += `;\n${audio.label}anull[aout]`;
      args = ["-map", "[aout]", "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-movflags", "+faststart", "-threads", String(ctx.threads), "-f", "mp4"];
    }

    const relative = previewFile(clipId, picture);
    const finalPath = path.join(dir, relative);
    const temp = path.join(dir, PREVIEW_DIR, `part-${job.id}-${path.basename(relative)}`);
    const script = path.join(dir, "tmp", `${job.id}-preview.txt`);
    await mkdir(path.dirname(script), { recursive: true });
    await mkdir(path.dirname(temp), { recursive: true });
    await writeFile(script, graph);
    ctx.progress(0.02, "cut");
    try {
      await ffmpeg(ctx, { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: keptMs / 1000, onProgress: (fraction) => ctx.progress(0.02 + 0.96 * fraction, "cut") }, [...inputs, "-filter_complex_script", script, ...args, temp]);
      await rename(temp, finalPath);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    } finally {
      await rm(script, { force: true });
    }
    const info = await stat(finalPath);
    return { file: relative, kind: picture ? "video" : "audio", durationMs: Math.round(keptMs), bytes: info.size, wallMs: Date.now() - startedAt };
  };
}

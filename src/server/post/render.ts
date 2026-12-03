import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TranscriptFile } from "../../shared/transcript.js";
import { captionFilter, captionSidecars, captionStyleById, layoutCaptions, toAss } from "../../shared/captions.js";
import { END_CARD_MS, HOOK_CARD_MS, joinOverlapFrames, NO_EFFECTS, parseEffects, type ShortEffects } from "../../shared/effects.js";
import { complement, keptRanges, normalize, type Edl, type Range } from "../../shared/edl.js";
import type { Background } from "../../shared/layout.js";
import { remapScenes, type Scene } from "../../shared/scenes.js";
import { excerptPieces, parseSegments, scenesOnSegments, wordsOnSegments } from "../../shared/segments.js";
import { gopFrames, presetAspect, presetById, type AudioPreset, type Preset, type VideoPreset } from "../../shared/presets.js";
import type { JobRecord, ProjectFile, ProjectSource } from "../../shared/project.js";
import { frameMs } from "../../shared/project.js";
import { studioSegments, type StudioSegment } from "../../shared/studio-scene.js";
import type { Config } from "../config.js";
import { TRANSCRIPT_FILE } from "./transcribe.js";
import { readEdl } from "./edl-store.js";
import { boostFilter, microphoneLevels } from "./mic-levels.js";
import { cleanInputsGraph, DEFAULT_CLEAN, prepareClean, type CleanOptions, type CleanTrack } from "./audio-clean.js";
import { cardsOf, layoutSources, resolveScenes } from "./layout-plan.js";
import { FONTS_DIR, layoutVideoGraph } from "./render-layout.js";
import { readScenes } from "./scenes-store.js";
import { addExport } from "./exports.js";
import { dropAfterExport } from "./retention.js";
import { ffmpeg, runTool, type ToolContext } from "./exec.js";
import type { JobContext } from "./jobs.js";
import type { ProjectStore } from "./projects.js";
import { FADE_MS } from "./render-audio.js";
import { endCardGraph, programEffectsGraph, programFrames } from "./render-effects.js";

export interface RenderDeps {
  config: Config;
  store: ProjectStore;
}

/** `{s, e}` in ms on the project timeline, or null when the whole recording is rendered. */
export function parseRenderRange(value: unknown, durationMs: number): Range | null {
  if (value === undefined || value === null) return null;
  const range = value as Partial<Range>;
  if (typeof range.s !== "number" || typeof range.e !== "number" || !Number.isFinite(range.s) || !Number.isFinite(range.e) || range.s < 0 || range.e <= range.s) throw new Error("invalid range");
  return { s: Math.round(range.s), e: Math.min(durationMs, Math.round(range.e)) };
}

export interface Loudness {
  lufs: number;
  truePeakDb: number;
}

/** Kept ranges snapped to the frame grid of `fps`, so audio and video are cut at the same instants. */
export function snapRanges(kept: Range[], fps: number): Range[] {
  const frame = frameMs(fps);
  const out: Range[] = [];
  for (const range of kept) {
    const s = Math.round(range.s / frame) * frame;
    const e = Math.round(range.e / frame) * frame;
    if (e - s < frame / 2) continue;
    const last = out[out.length - 1];
    if (last && s <= last.e) last.e = Math.max(last.e, e);
    else out.push({ s, e });
  }
  return out;
}

const sec = (ms: number): string => (ms / 1000).toFixed(6);

/**
 * Audio of the program: every conformed track mixed, cut to the kept ranges with a short fade on every join, as
 * stereo. With `overlapMs` the joins are crossfades of that length (the pieces overlap: the program is shorter by that much per
 * join). Returns the graph text and the label of its output.
 */
export function audioProgramGraph(inputs: number, kept: Range[], totalMs: number, fadeMs = FADE_MS, wired?: { lines: string[]; labels: string[] }, overlapMs = 0, sizes?: number[]): { graph: string; label: string } {
  const lines: string[] = [...(wired?.lines ?? [])];
  const pads = wired?.labels ?? Array.from({ length: inputs }, (_, i) => `[${i}:a]`);
  const mix = inputs === 1 ? `${pads[0]}alimiter=limit=0.95[mix]` : `${pads.join("")}amix=inputs=${inputs}:normalize=0:duration=longest,alimiter=limit=0.95[mix]`;
  lines.push(mix);
  if (kept.length === 1) {
    lines.push(`[mix]atrim=start=${sec((kept[0] as Range).s)}:end=${sec((kept[0] as Range).e)},asetpts=PTS-STARTPTS[cat]`);
  } else {
    lines.push(`[mix]asplit=${kept.length}${kept.map((_, i) => `[s${i}]`).join("")}`);
    // The pieces of one excerpt (a cut of the episode inside it) meet in a plain cut; only the excerpts overlap at a transition.
    const groups: Range[][] = [];
    let at = 0;
    for (const size of sizes ?? kept.map(() => 1)) {
      groups.push(kept.slice(at, at + size));
      at += size;
    }
    const length = (range: Range): number => range.e - range.s;
    const groupMs = groups.map((group) => group.reduce((sum, range) => sum + length(range), 0));
    // where each excerpt starts in the program (ms)
    const starts: number[] = [];
    groupMs.forEach((ms, g) => starts.push(g === 0 ? 0 : (starts[g - 1] as number) + (groupMs[g - 1] as number) - overlapMs));
    const overlapping = overlapMs > 0;
    let index = 0;
    const joined: string[] = [];
    groups.forEach((group, g) => {
      const labels: string[] = [];
      group.forEach((range, k) => {
        const i = index++;
        const fade = Math.min(fadeMs, length(range) / 2);
        const f = [`atrim=start=${sec(range.s)}:end=${sec(range.e)}`, "asetpts=PTS-STARTPTS"];
        // a piece fades at a plain cut and at the ends of the program; where the excerpts overlap, the excerpt fades over the overlap instead
        // (the same linear crossfade as acrossfade, without it: acrossfade after an asplit deadlocks ffmpeg 6.1)
        if (fade > 0 && range.s > 0 && (!overlapping || k > 0 || g === 0)) f.push(`afade=t=in:st=0:d=${sec(fade)}`);
        if (fade > 0 && range.e < totalMs && (!overlapping || k < group.length - 1 || g === groups.length - 1)) f.push(`afade=t=out:st=${sec(length(range) - fade)}:d=${sec(fade)}`);
        lines.push(`[s${i}]${f.join(",")}[k${i}]`);
        labels.push(`[k${i}]`);
      });
      if (!overlapping) return void joined.push(...labels);
      const f = group.length > 1 ? [`concat=n=${group.length}:v=0:a=1`] : ["anull"];
      if (g > 0) f.push(`afade=t=in:st=0:d=${sec(overlapMs)}`);
      if (g < groups.length - 1) f.push(`afade=t=out:st=${sec((groupMs[g] as number) - overlapMs)}:d=${sec(overlapMs)}`);
      if (starts[g]) f.push(`adelay=delays=${(starts[g] as number).toFixed(3)}:all=1`);
      lines.push(`${labels.join("")}${f.join(",")}[g${g}]`);
      joined.push(`[g${g}]`);
    });
    lines.push(overlapping ? `${joined.join("")}amix=inputs=${joined.length}:normalize=0:duration=longest[cat]` : `${joined.join("")}concat=n=${joined.length}:v=0:a=1[cat]`);
  }
  lines.push("[cat]pan=stereo|c0=c0|c1=c0[stereo]");
  return { graph: lines.join(";\n"), label: "[stereo]" };
}

/** x264 + AAC settings for an upload to YouTube: High profile, 4:2:0, 2 B-frames, closed GOP of half a second, moov first, no edit list. */
export function videoEncodeArgs(preset: VideoPreset, threads: number, x264Preset: string): string[] {
  const gop = gopFrames(preset.fps);
  return [
    "-c:v", "libx264", "-preset", x264Preset, "-profile:v", "high", "-pix_fmt", "yuv420p",
    "-b:v", String(preset.videoBitrate), "-maxrate", String(Math.round(preset.videoBitrate * 1.25)), "-bufsize", String(preset.videoBitrate * 2),
    "-bf", "2", "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0", "-flags", "+cgop",
    "-x264-params", `open-gop=0:bframes=2:keyint=${gop}:min-keyint=${gop}`,
    "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-c:a", "aac", "-b:a", String(preset.audioBitrate), "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart+negative_cts_offsets", "-use_editlist", "0", "-threads", String(threads), "-f", "mp4",
  ];
}

export interface Measured {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/** First loudnorm pass: measures the program audio without writing it. */
/** An ffmpeg input: its file and the options that go right before it. */
export interface RenderInput {
  file: string;
  args?: string[];
}

export const inputArgs = (inputs: RenderInput[]): string[] => inputs.flatMap((input) => [...(input.args ?? []), "-i", input.file]);

export async function measureLoudness(ctx: JobContext, deps: RenderDeps, dir: string, inputs: RenderInput[], graph: string, label: string, target: Loudness): Promise<Measured> {
  const script = path.join(dir, "tmp", `${ctx.jobId}-measure.txt`);
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(script, `${graph};\n${label}loudnorm=I=${target.lufs}:TP=${target.truePeakDb}:LRA=11:print_format=json[out]`);
  try {
    const { stderr } = await runTool(ctx, deps.config.ffmpegPath, ["-nostdin", "-hide_banner", "-nostats", "-loglevel", "info", "-y", ...inputArgs(inputs), "-filter_complex_script", script, "-map", "[out]", "-f", "null", "-"]);
    const json = /\{[^{}]*"input_i"[^{}]*\}/.exec(stderr)?.[0];
    if (!json) throw new Error("loudness measurement produced no result");
    return JSON.parse(json) as Measured;
  } finally {
    await rm(script, { force: true });
  }
}

export const loudnormFilter = (target: Loudness, measured: Measured): string =>
  `loudnorm=I=${target.lufs}:TP=${target.truePeakDb}:LRA=11:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true,aresample=48000`;

function audioEncodeArgs(preset: AudioPreset): string[] {
  return preset.codec === "mp3"
    ? ["-c:a", "libmp3lame", "-b:a", String(preset.bitrate), "-ar", "48000", "-f", "mp3"]
    : ["-c:a", "pcm_s16le", "-ar", "48000", "-f", "wav"];
}

/**
 * Scenes of the program on the output timeline. A render that names one source shows only that picture; otherwise the
 * saved scene plan decides (automatic active-speaker switching plus the manual overrides).
 */
export async function programScenes(project: ProjectFile, dir: string, kept: Range[], wanted: unknown, ordered = false): Promise<Scene[]> {
  let scenes: Scene[];
  if (typeof wanted === "string") {
    if (!layoutSources(project).some((source) => source.id === wanted)) throw new Error("that source has no video");
    scenes = [{ s: 0, e: project.durationMs, layout: "solo", sources: [wanted] }];
  } else {
    scenes = await resolveScenes(project, dir, (await readScenes(dir)).plan);
  }
  if (scenes.length === 0) throw new Error("this project has no video: pick an audio preset");
  // a short of several excerpts plays them in its own order: the scenes follow the excerpts, not the cuts of the episode
  return ordered ? scenesOnSegments(scenes, kept) : remapScenes(scenes, { removed: complement(kept, 0, project.durationMs) });
}

/**
 * The ffmpeg inputs of the audio program (the conformed tracks, plus the files the cleanup adds) and the graph lines that lift the quiet microphones
 * and wire the cleaned tracks in. The caller removes `cleanDir`. Shared by the export and the studio render.
 */
export async function audioProgramInputs(project: ProjectFile, dir: string, audioSources: ProjectSource[], cleanOptions: CleanOptions | null, cleanDir: string): Promise<{ inputs: RenderInput[]; wired: { lines: string[]; labels: string[] } | undefined }> {
  const inputs: RenderInput[] = audioSources.map((source) => ({ file: path.join(dir, source.audio?.file ?? "") }));
  const { levels: levelsById, boosts } = await microphoneLevels(project, dir);
  const lifted = audioSources.map((source, index) => ((boosts.get(source.id) ?? 0) > 0 ? { line: `[${index}:a]${boostFilter(boosts.get(source.id) ?? 0)}[bo${index}]`, label: `[bo${index}]` } : null));
  let wired: { lines: string[]; labels: string[] } | undefined = lifted.some(Boolean)
    ? { lines: lifted.flatMap((item) => (item ? [item.line] : [])), labels: lifted.map((item, index) => item?.label ?? `[${index}:a]`) }
    : undefined;
  if (cleanOptions) {
    // microphones only: the sound of a shared screen stays in the mix as it is
    const mics = audioSources.map((source, index) => ({ source, index })).filter(({ source }) => source.kind !== "screen");
    const tracks: CleanTrack[] = mics.map(({ source }) => ({ id: source.id, file: path.join(dir, source.audio?.file ?? ""), levels: levelsById.get(source.id) as Int8Array }));
    await mkdir(cleanDir, { recursive: true });
    const prepared = await prepareClean(cleanOptions, tracks, cleanDir);
    const first = inputs.length;
    prepared.extraInputs.forEach((file, i) => inputs.push({ file, args: prepared.inputArgs[i] ?? [] }));
    const cleaned = cleanInputsGraph(prepared, mics.map(({ index }) => index), first, mics.map(({ index }) => lifted[index]?.label ?? `[${index}:a]`));
    const labels = wired?.labels ?? audioSources.map((_, index) => `[${index}:a]`);
    mics.forEach(({ index }, k) => { labels[index] = cleaned.labels[k] as string; });
    wired = { lines: [...(wired?.lines ?? []), ...cleaned.lines], labels };
  }
  return { inputs, wired };
}

/**
 * Export: cuts the edit into the program, normalises the loudness (two passes) and encodes one file per preset into
 * `exports/<job id>/`. Audio comes from the conformed tracks, video from the original recording conformed at full size.
 */
export function renderHandler(deps: RenderDeps) {
  return async (ctx: JobContext, job: JobRecord): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    const preset: Preset | null = presetById(String(job.params.preset ?? ""));
    if (!preset) throw new Error("unknown preset");
    const project = await deps.store.require(job.sid);
    const dir = deps.store.dir(job.sid);
    const audioSources = project.sources.filter((source) => source.audio !== null);
    if (audioSources.length === 0) throw new Error("no conformed audio: run the conform job first");
    const edl: Edl & { rev: number } = await readEdl(dir);
    const fps = preset.kind === "video" ? preset.fps : 30;
    // A clip renders only its range of the (cut) recording; a short of several excerpts renders them in its own order, with the cuts of the episode taken out of each.
    const segments = job.params.segments === undefined ? null : parseSegments(job.params.segments, project.durationMs);
    const range = segments ? null : parseRenderRange(job.params.range, project.durationMs);
    const effective: Edl = range ? { removed: normalize([...edl.removed, { s: 0, e: range.s }, { s: range.e, e: project.durationMs }], project.durationMs) } : edl;
    // `kept` are the pieces that play; of a short, `sizes` says how many pieces each excerpt has (a cut of the episode inside an excerpt splits it into pieces that meet in a plain cut)
    const shortPieces = segments ? excerptPieces(segments, edl, fps) : null;
    const kept = shortPieces ? shortPieces.pieces : snapRanges(keptRanges(effective, project.durationMs), fps);
    const sizes = shortPieces ? shortPieces.sizes : undefined;
    if (kept.length === 0) throw new Error("everything is removed");
    const keptMs = kept.reduce((sum, range) => sum + (range.e - range.s), 0);
    // effects (a video only): the push-in and the joins work on the excerpts of a compilation; a single stretch is one piece
    const effects: ShortEffects = preset.kind === "video" ? parseEffects(job.params.effects) : NO_EFFECTS;
    // the effects see excerpts, not pieces: a transition goes between two excerpts, and the push-in runs across the cut inside one
    const framesOf = (range: Range): number => Math.round((range.e - range.s) / frameMs(fps));
    const pieceFrames: number[] = [];
    if (sizes) {
      let from = 0;
      for (const size of sizes) {
        pieceFrames.push(kept.slice(from, from + size).reduce((sum, range) => sum + framesOf(range), 0));
        from += size;
      }
    } else pieceFrames.push(kept.reduce((sum, range) => sum + framesOf(range), 0));
    const overlapFrames = segments ? joinOverlapFrames(effects.transitions, fps, pieceFrames) : 0;
    const overlapMs = (overlapFrames / fps) * 1000;
    const endMs = effects.endCard ? END_CARD_MS : 0;
    // the length of the file: the excerpts, less what each transition overlaps, plus the end card
    const programMs = overlapFrames === 0 && endMs === 0 ? keptMs : (programFrames(pieceFrames, overlapFrames) / fps) * 1000 + endMs;
    const target: Loudness = {
      lufs: typeof job.params.lufs === "number" ? job.params.lufs : deps.config.post.loudnessLufs,
      truePeakDb: typeof job.params.truePeakDb === "number" ? job.params.truePeakDb : deps.config.post.truePeakDb,
    };
    const loudnessOn = job.params.normalize !== false;

    const cleanDir = path.join(dir, "tmp", `${job.id}-clean`);
    const { inputs, wired } = await audioProgramInputs(project, dir, audioSources, parseClean(job.params.clean, deps.config), cleanDir);
    const audio = audioProgramGraph(audioSources.length, kept, project.durationMs, undefined, wired, overlapMs, sizes);
    let measured: Measured | null = null;
    ctx.progress(0.01, "loudness");
    if (loudnessOn) measured = await measureLoudness(ctx, deps, dir, inputs, audio.graph, audio.label, target);
    // a silent program has nothing to normalise (loudnorm measures -inf and refuses it)
    if (measured && !(Number(measured.input_i) > -70)) measured = null;
    ctx.progress(0.1, "encode");

    const outDir = path.join(dir, "exports", job.id);
    await mkdir(outDir, { recursive: true });
    const clipTag = typeof job.params.clip === "string" && /^[a-z0-9-]{1,64}$/.test(job.params.clip) ? `-${job.params.clip}` : "";
    const base = `export-${preset.id}${clipTag}.${preset.extension}`;
    const temp = path.join(outDir, `part-${base}`);
    let graph = audio.graph;
    // The AAC encoder adds 1024 samples of priming silence. With no edit list to skip them, the audio is advanced by
    // that much (and padded at the end), so decoded audio and video line up.
    const advance = preset.kind === "video" ? `${endMs > 0 ? `,apad=pad_dur=${sec(endMs)}` : ""},atrim=start_sample=1024,asetpts=PTS-STARTPTS,apad=pad_len=1024` : "";
    const aLabel = `${audio.label}${measured ? loudnormFilter(target, measured) : "anull"}${advance}[aout]`;
    graph += `;\n${aLabel}`;
    let args: string[];
    let videoLabel: string;
    const cleanup: string[] = [];
    // the words of the program: those of the kept ranges moved to where they play
    const removed = segments ? [] : complement(kept, 0, project.durationMs);
    const programWords = (all: TranscriptFile["words"]): TranscriptFile["words"] => (segments ? wordsOnSegments(all, kept, overlapMs, sizes) : all);
    if (preset.kind === "video") {
      const scenes = await programScenes(project, dir, kept, job.params.source, segments !== null);
      const used = new Set(scenes.flatMap((scene) => scene.sources));
      const videoInputs: { source: ProjectSource; input: number }[] = [];
      for (const source of project.sources.filter((item) => item.hasVideo && used.has(item.id))) {
        inputs.push({ file: await deps.store.localSource(job.sid, source.sourceKey, source.id) });
        videoInputs.push({ source, input: inputs.length - 1 });
      }
      // the studio recordings of the cameras that a scene shows in the studio look; the rest of the project's studio files are never opened
      const studioInputs: { source: StudioSegment; input: number }[] = [];
      // a short (cut from segments) is checked in plain tiles in its preview, so its export is plain as well
      const studioCameras = new Set(segments ? [] : scenes.filter((scene) => scene.look === "studio").flatMap((scene) => scene.sources));
      for (const segment of studioSegments(project.sources)) {
        if (segment.studio.cameraId === null || !studioCameras.has(segment.studio.cameraId)) continue;
        inputs.push({ file: await deps.store.localSource(job.sid, segment.sourceKey, segment.id) });
        studioInputs.push({ source: segment, input: inputs.length - 1 });
      }
      const saved = await readScenes(dir);
      const aspect = presetAspect(preset);
      const background: Background = saved.rev === 0 && aspect !== "16:9" ? { kind: "blur", sigma: 40 } : saved.background;
      const video = layoutVideoGraph({ inputs: videoInputs, studio: studioInputs, cards: cardsOf(project).filter((card) => used.has(card.id)).map((card) => ({ id: card.id, name: card.name })), canvas: { width: preset.width, height: preset.height }, fps: preset.fps, scenes, kept, totalMs: project.durationMs, background });
      graph += `;\n${video.graph}`;
      videoLabel = video.label;
      const shaped = programEffectsGraph({ label: videoLabel, canvas: { width: preset.width, height: preset.height }, fps: preset.fps, pieceFrames, overlapFrames, transition: effects.transitions, pushIn: effects.pushIn, progressBar: effects.progressBar });
      if (shaped.lines.length > 0) graph += `;\n${shaped.lines.join(";\n")}`;
      videoLabel = shaped.label;
      const captionsParam = job.params.captions;
      const captionsOn = captionsParam !== undefined && captionsParam !== null && captionsParam !== false;
      if (captionsOn || effects.hook !== null) {
        const styleId = !captionsOn ? "clean" : typeof captionsParam === "object" && captionsParam !== null && typeof (captionsParam as Record<string, unknown>).style === "string" ? String((captionsParam as Record<string, unknown>).style) : "clean";
        const style = captionStyleById(styleId);
        if (!style) throw new Error(`unknown caption style ${styleId}`);
        const transcript = await readTranscript(dir);
        const canvas = { width: preset.width, height: preset.height };
        // the hook card is part of the same ASS file; without captions the file holds the card alone
        const events = captionsOn ? layoutCaptions(programWords(transcript.words), canvas, style, { removed }) : [];
        const ass = path.join(dir, "tmp", `${job.id}-captions.ass`);
        await writeFile(ass, toAss(events, canvas, style, effects.hook !== null ? { hook: { text: effects.hook, startMs: 0, endMs: HOOK_CARD_MS } } : {}));
        graph += `;\n${videoLabel}${captionFilter(ass, FONTS_DIR)}[vcap]`;
        videoLabel = "[vcap]";
        cleanup.push(ass);
      }
      if (effects.endCard) {
        const ended = endCardGraph(videoLabel, effects.endCard, { width: preset.width, height: preset.height }, preset.fps);
        graph += `;\n${ended.lines.join(";\n")}`;
        videoLabel = ended.label;
      }
      const x264Preset = typeof job.params.x264Preset === "string" && /^[a-z]+$/.test(job.params.x264Preset) ? job.params.x264Preset : "veryfast";
      args = ["-map", videoLabel, "-map", "[aout]", ...videoEncodeArgs(preset, ctx.threads, x264Preset), "-t", sec(programMs), temp];
    } else {
      args = ["-map", "[aout]", ...audioEncodeArgs(preset), temp];
    }
    const script = path.join(dir, "tmp", `${job.id}-render.txt`);
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, graph);
    try {
      await ffmpeg(ctx, { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads, expectedSec: programMs / 1000, onProgress: (fraction) => ctx.progress(0.1 + 0.88 * fraction, "encode") }, [...inputArgs(inputs), "-filter_complex_script", script, ...args]);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    } finally {
      await rm(script, { force: true });
      for (const file of cleanup) await rm(file, { force: true });
      await rm(cleanDir, { recursive: true, force: true });
    }
    const finalPath = path.join(outDir, base);
    await rename(temp, finalPath);
    const info = await stat(finalPath);
    if (job.params.captions !== undefined && job.params.captions !== false && preset.kind === "video" && job.params.sidecars !== false) {
      const transcript = await readTranscript(dir);
      const names = new Map(transcript.speakers.map((speaker) => [speaker.pid, speaker.name]));
      const sidecars = captionSidecars(programWords(transcript.words), { removed, speakers: true, nameOf: (pid) => names.get(pid) ?? pid });
      await writeFile(path.join(outDir, `export-${preset.id}${clipTag}.srt`), sidecars.srt);
      await writeFile(path.join(outDir, `export-${preset.id}${clipTag}.vtt`), sidecars.vtt);
    }
    await addExport(dir, { id: job.id, preset: preset.id, file: path.join("exports", job.id, base), bytes: info.size, durationMs: Math.round(programMs), createdAtMs: Date.now(), loudnessLufs: loudnessOn ? target.lufs : null, edlRev: edl.rev });
    await dropAfterExport(deps.store, job.sid, deps.config.post.retention, job.params.clip);
    return { file: path.join("exports", job.id, base), bytes: info.size, keptMs: programMs, wallMs: Date.now() - startedAt, measured };
  };
}

/** The cleanup options of a render request, or null when nothing is switched on. The denoiser model lives in the models directory. */
export function parseClean(value: unknown, config: Config): CleanOptions | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const options: CleanOptions = {
    ...DEFAULT_CLEAN,
    level: o.level === true,
    bleedGate: o.bleedGate === true,
    denoise: o.denoise === true,
    ...(typeof o.bleedGateDb === "number" ? { bleedGateDb: o.bleedGateDb } : {}),
    rnnoiseModel: path.join(config.post.modelsDir, "rnnoise", "bd.rnnn"),
  };
  return options.level || options.bleedGate || options.denoise ? options : null;
}

async function readTranscript(dir: string): Promise<TranscriptFile> {
  try {
    return JSON.parse(await readFile(path.join(dir, TRANSCRIPT_FILE), "utf8")) as TranscriptFile;
  } catch {
    throw new Error("captions need a transcript: run the transcript job first");
  }
}

export type { ToolContext };

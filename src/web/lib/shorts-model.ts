// What the Shorts step knows about one approved short: the render it would make now (the params of the `render` job), the state it is
// in (from its newest render job and from whether the file is still on the server), whether it changed since the render, and how long a
// render takes. Pure functions over the page's state; no DOM.

import { clipLengthMs, clipSegments, type ClipProject } from "../../shared/clips.js";
import { effectsOfShort, styleOf } from "../../shared/effects.js";
import { estimateRenderMs, roundEstimate } from "../../shared/render-estimate.js";
import { presetById } from "../../shared/presets.js";
import type { JobRecord } from "../../shared/project.js";
import type { ExportRecord } from "./project-api.js";

/** A short is meant for a vertical feed; a recording without picture gets the audio format instead. */
export const CLIP_PRESET = "vertical-1080p30";
export const AUDIO_CLIP_PRESET = "audio-mp3";
export const DEFAULT_CAPTIONS = "clean";

export const ACTIVE_JOB = new Set(["queued", "running"]);

/** What the render of a short depends on besides the short itself. */
export interface RenderContext {
  /** The recording has a picture (a video format can be rendered). */
  hasVideo: boolean;
  transcriptDone: boolean;
  /** The small line of the end card, in the page's language. */
  endLine: string;
}

export const isVideoShort = (clip: ClipProject): boolean => presetById(clip.preset)?.kind === "video";

/** The caption preset of a saved short: the stored one, or the default (clean once there is a transcript). */
export const captionStyleOf = (clip: ClipProject, transcriptDone: boolean): string => styleOf(clip).captions ?? (transcriptDone ? DEFAULT_CAPTIONS : "off");

/**
 * The params of the `render` job for a short, without `clip`: the format, the captions (`{ style, position?, highlight? }` or false), the
 * effects (hook, joins, push-in, bar, end card, hook length, audio fade, accent) and the range or the excerpts. Both the click and the
 * "changed since the render" test use this one function, so they cannot disagree.
 */
export function renderParamsOf(clip: ClipProject, ctx: RenderContext): Record<string, unknown> {
  const range = clip.segments !== undefined && clip.segments.length > 1 ? { segments: clip.segments.map((part) => ({ s: part.s, e: part.e })) } : { range: { s: clip.s, e: clip.e } };
  if (!isVideoShort(clip)) return { preset: clip.preset, ...range };
  const style = styleOf(clip);
  const effects = effectsOfShort(clip, ctx.endLine);
  const caption = captionStyleOf(clip, ctx.transcriptDone);
  return {
    preset: clip.preset,
    captions: caption === "off" ? false : { style: caption, ...(style.captionPosition ? { position: style.captionPosition } : {}), ...(style.accent ? { highlight: style.accent } : {}) },
    effects: {
      hook: effects.hook ?? false,
      transitions: effects.transitions,
      pushIn: effects.pushIn,
      progressBar: effects.progressBar,
      endCard: effects.endCard ?? false,
      hookMs: effects.hookMs,
      audioFade: effects.audioFade,
      accent: effects.accent ?? false,
    },
    ...range,
  };
}

const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(o[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

/**
 * Whether a render job was made with what the short says now. Every param the page sends is compared with the same param of the job;
 * params the server added to the job (`clip`, defaults) are not looked at.
 */
export function sameRender(jobParams: Record<string, unknown>, now: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(now)) if (stable(jobParams[key]) !== stable(value)) return false;
  // a short that became (or stopped being) a compilation since the render is a different short even if the shared keys agree
  return "segments" in now === "segments" in jobParams && "range" in now === "range" in jobParams;
}

export type ShortState = "approved" | "queued" | "rendering" | "done" | "deleted" | "failed";

/** What the page shows of one approved short. */
export interface ShortView {
  state: ShortState;
  /** The newest render job that counts (running, queued, failed, or the one the file comes from). */
  job: JobRecord | undefined;
  /** The newest finished render (done and its export record), also while a newer one runs: the file that plays. */
  finished: JobRecord | undefined;
  /** The export record of `finished`; its `exists` says whether the file is on the server. */
  record: ExportRecord | undefined;
  /** The short has a file that is there, and its settings are not the ones it was rendered with. */
  changed: boolean;
}

const newestFirst = (a: JobRecord, b: JobRecord): number => b.createdAtMs - a.createdAtMs;

/**
 * The state of an approved short. "Done" is a finished render job AND an export record of that job whose file exists; a finished render
 * whose file is gone is "deleted". A cancelled job is as if it was never made.
 */
export function shortView(clip: ClipProject, jobs: JobRecord[], exports: ExportRecord[], ctx: RenderContext): ShortView {
  const own = jobs.filter((job) => job.kind === "render" && job.params.clip === clip.id && job.status !== "canceled").sort(newestFirst);
  const finished = own.find((job) => job.status === "done");
  const record = finished ? exports.find((item) => item.id === finished.id) : undefined;
  const job = own[0];
  const changed = finished !== undefined && record?.exists === true && !sameRender(finished.params, renderParamsOf(clip, ctx));
  let state: ShortState;
  if (job?.status === "queued") state = "queued";
  else if (job?.status === "running") state = "rendering";
  else if (job?.status === "failed") state = "failed";
  else if (finished) state = record?.exists === true ? "done" : "deleted";
  else state = "approved";
  return { state, job, finished, record, changed };
}

/** The input of the time estimate of a render of this short. */
export function estimateInputOf(clip: ClipProject): Parameters<typeof estimateRenderMs>[0] {
  const style = styleOf(clip);
  return { programMs: clipLengthMs(clip), excerpts: clipSegments(clip).length, video: isVideoShort(clip), pushIn: style.pushIn, transitions: style.transitions, progressBar: style.progressBar, endCard: style.endCard };
}

/** How long a render of this short takes, ms, rounded as the page says it ("about 0:25"; not under 5 s). */
export const estimateMsOf = (clip: ClipProject, calibration: number | undefined): number => roundEstimate(estimateRenderMs(estimateInputOf(clip), calibration ?? 1)) * 1000;

/** A sensible file name for the download of a short, from its name: lower case, no accents, dashes. */
export function downloadName(name: string, extension: string): string {
  const slug = name
    .toLowerCase()
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "short"}.${extension}`;
}

/** The caption sidecar next to a rendered video (`…/export-<preset>-<clip>.mp4` → `….srt`); the render writes it whenever it burned captions in. */
export const srtOf = (file: string): string => file.replace(/\.[^./]+$/, ".srt");

/** The shorts that "Render approved" queues: approved without a file (or whose file is gone), or finished but changed since. Never one that is queued or running. */
export function renderable(views: { clip: ClipProject; view: ShortView }[]): { clip: ClipProject; view: ShortView }[] {
  return views.filter(({ view }) => view.state === "approved" || view.state === "deleted" || view.state === "failed" || (view.state === "done" && view.changed));
}

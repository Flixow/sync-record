import { captionStyleById } from "../../shared/captions.js";
import { parseEffects } from "../../shared/effects.js";
import { presetById } from "../../shared/presets.js";
import type { JobRecord } from "../../shared/project.js";
import type { TelemetryEvents } from "../telemetry.js";

/** The failure of a job as a word: its reason class, else `ffmpeg_exit_<code>` read from the message, else `error`. Never the message itself. */
function failureWord(job: JobRecord): string {
  if (job.reason && /^[a-z0-9_]{1,40}$/.test(job.reason)) return job.reason;
  const code = /exited? (?:with )?code (-?\d{1,3})/i.exec(job.error ?? "")?.[1];
  return code ? `ffmpeg_exit_${code}` : "error";
}

export function failedJobEvent(job: JobRecord): TelemetryEvents["job_failed"] {
  const stage = job.stage !== null && /^[a-z]{1,20}$/.test(job.stage) ? job.stage : undefined;
  return { kind: job.kind, ...(stage ? { stage } : {}), reason: failureWord(job), ...(job.startedAtMs !== null ? { wallMs: (job.endedAtMs ?? Date.now()) - job.startedAtMs } : {}) };
}

/** The effects a render asked for, as fixed words joined by "+" (`hook+pushin+bar+end+crossfade`): enough to see which styles are slow, nothing of the text. */
function effectsWord(params: Record<string, unknown>): string | undefined {
  try {
    const effects = parseEffects(params.effects);
    const words = [effects.hook !== null ? "hook" : "", effects.pushIn ? "pushin" : "", effects.progressBar ? "bar" : "", effects.endCard ? "end" : "", effects.transitions !== "cut" ? effects.transitions : "", effects.audioFade ? "fade" : ""].filter(Boolean);
    const captions = params.captions;
    const style = typeof captions === "object" && captions !== null ? (captions as Record<string, unknown>).style : captions === undefined || captions === false ? undefined : "clean";
    if (typeof style === "string" && captionStyleById(style)) words.push(`cap-${style}`);
    return words.length > 0 ? words.join("+") : "plain";
  } catch {
    return undefined;
  }
}

export function doneJobEvent(job: JobRecord, threads: number, load1: number): TelemetryEvents["job_done"] {
  const started = job.startedAtMs ?? job.createdAtMs;
  const event: TelemetryEvents["job_done"] = {
    kind: job.kind,
    wallMs: (job.endedAtMs ?? Date.now()) - started,
    waitMs: Math.max(0, started - job.createdAtMs),
    stageMs: Object.fromEntries(Object.entries(job.stageMs ?? {}).filter(([stage]) => /^[a-z]{1,20}$/.test(stage)).map(([stage, ms]) => [stage, Math.round(ms)])),
    threads,
    load1: Math.round(load1 * 10) / 10,
    ...(job.estimateMs === undefined ? {} : { estimateMs: job.estimateMs }),
  };
  if (job.kind === "render") {
    const keptMs = job.result?.keptMs;
    if (typeof keptMs === "number") event.programSec = Math.round(keptMs / 100) / 10;
    if (Array.isArray(job.params.segments)) event.excerpts = job.params.segments.length;
    const preset = presetById(String(job.params.preset));
    if (preset) event.preset = preset.id;
    const effects = effectsWord(job.params);
    if (effects) event.effects = effects;
  }
  return event;
}

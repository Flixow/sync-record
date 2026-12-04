// The words of the page about render stages and time: "Building the video 45%", "about 0:15 left", "starts in about 0:40".

import { roundEstimate, roundEta } from "../../shared/render-estimate.js";
import type { JobRecord } from "../../shared/project.js";
import { t } from "../i18n/index.js";

/** m:ss for a number of ms (no tenths): "0:25", "1:30". */
export function clockMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** "0:25" for an estimate or a start time: rounded to 5 s, never under 5 s. */
export const aboutClock = (ms: number): string => clockMs(roundEstimate(ms) * 1000);

export type RenderStage = "queued" | "loudness" | "encode" | "save";

/** The stage of a render job, in the words of the page: the server's stage name plus the encode fraction (0.10 to 0.98 is 0 to 100%). */
export function renderStage(job: JobRecord): RenderStage {
  if (job.status === "queued") return "queued";
  if (job.stage === "loudness") return "loudness";
  if (job.stage === "encode" && job.progress < 0.98) return "encode";
  // before the first stage is reported the render is still measuring loudness; past the encode it writes the file
  return job.stage === null ? "loudness" : "save";
}

/** The encode fraction of a render job as a percent: the server's 0.10..0.98 is 0..100. */
export const encodePercent = (job: JobRecord): number => Math.max(0, Math.min(100, Math.floor(((job.progress - 0.1) / 0.88) * 100)));

/** The stage of a job as words: "Queued", "Levelling loudness", "Building the video 45%", "Saving the file"; the preparation of the preview says its own. */
export function stageWords(job: JobRecord): string {
  if (job.status === "queued") return t("sh.stage.queued");
  if (job.kind === "conform") return t("sh.stage.prepare", { percent: Math.round(job.progress * 100) });
  const stage = renderStage(job);
  if (stage === "loudness") return t("sh.stage.loudness");
  if (stage === "encode") return t("sh.stage.encode", { percent: encodePercent(job) });
  return t("sh.stage.save");
}

/** "about 0:15 left" / "a few seconds left" for a running job, "starts in about 0:40" for a queued one; empty when the server has no basis. */
export function etaWords(job: JobRecord): string {
  const timing = job.timing;
  if (!timing) return "";
  if (job.status === "queued") return timing.startsInMs === null ? "" : t("sh.eta.start", { time: aboutClock(timing.startsInMs) });
  if (job.status !== "running" || timing.remainingMs === null) return "";
  const eta = roundEta(timing.remainingMs);
  return eta.kind === "few" ? t("sh.eta.few") : t("sh.eta.left", { time: clockMs(eta.seconds * 1000) });
}

/** How long a running job has been going, "running for 0:12" (from the server's start time). */
export function elapsedWords(job: JobRecord, nowMs: number): string {
  return job.startedAtMs === null ? "" : t("sh.eta.elapsed", { time: clockMs(nowMs - job.startedAtMs) });
}

/** The two time phrases of a running job joined: "about 0:15 left · running for 0:12". */
export const timeLine = (job: JobRecord, nowMs: number): string => [etaWords(job), job.status === "running" ? elapsedWords(job, nowMs) : ""].filter(Boolean).join(" · ");

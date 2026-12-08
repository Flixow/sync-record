// What the page says about the jobs on the server: the global chip ("Render: Building the video 45% · about 0:15 left · 1 queued") and the list behind it.
// Pure functions over the jobs of the page's state; the DOM is in `views/jobs-chip.ts`.

import type { JobRecord } from "../../shared/project.js";
import { t } from "../i18n/index.js";
import { encodePercent, etaWords, renderStage, stageWords } from "./shorts-time.js";

export const isLive = (job: JobRecord): boolean => job.status === "queued" || job.status === "running";

/** A render of one short (the clip's id is in the params), by the browser-made render or the studio renderer. */
export const isShortRender = (job: JobRecord): boolean => (job.kind === "render" || job.kind === "short-studio-render") && typeof job.params.clip === "string";

/** The jobs that run or wait, the running one first, then the queue in the order it was made. */
export function liveJobs(jobs: readonly JobRecord[]): JobRecord[] {
  return jobs
    .filter(isLive)
    .sort((a, b) => (a.status === b.status ? a.createdAtMs - b.createdAtMs : a.status === "running" ? -1 : 1));
}

/** What a job is, in a few words: the name of the short for the render of one, else the kind of the job. */
export function jobTitle(job: JobRecord, nameOf: (clipId: string) => string | undefined): string {
  if (isShortRender(job)) return nameOf(job.params.clip as string) ?? t("jobs.kind.short");
  switch (job.kind) {
    case "render":
      return t("jobs.kind.episode");
    case "conform":
      return t("jobs.kind.conform");
    case "transcribe":
      return t("jobs.kind.transcribe");
    case "proxies":
      return t("jobs.kind.proxies");
    case "thumbnail":
    case "thumbnail-previews":
      return t("jobs.kind.cover");
    case "cut-preview":
    case "short-preview":
      return t("jobs.kind.preview");
    default:
      return t("jobs.kind.other");
  }
}

/** The stage of a job as words. The renders and the preparation of the preview say their stages; any other job says what it is and its percent. */
export function jobWords(job: JobRecord): string {
  if (job.status === "queued" || job.kind === "render" || job.kind === "conform") return stageWords(job);
  return t("jobs.words.percent", { label: jobTitle(job, () => undefined), percent: Math.round(job.progress * 100) });
}

/** The percent of a running job for its bar; null when the job has no percent to give (a queue wait, the loudness pass, the file being written). */
export function jobPercent(job: JobRecord): number | null {
  if (job.status !== "running") return null;
  if (job.kind === "render") return renderStage(job) === "encode" ? encodePercent(job) : null;
  return Math.max(0, Math.min(100, Math.round(job.progress * 100)));
}

/** How many jobs wait or run ahead of this one: the server's count (it knows other sessions too), else the live jobs of the page made earlier. */
export function jobsAhead(job: JobRecord, live: readonly JobRecord[]): number {
  return job.timing?.queueAhead ?? live.filter((other) => other.id !== job.id && other.createdAtMs < job.createdAtMs).length;
}

/** The line under a job in the list: "Queued, ahead of it: 1 · starts in about 0:10", or "Building the video 45% · about 0:15 left". */
export function jobLine(job: JobRecord, live: readonly JobRecord[]): string {
  if (job.status === "queued") {
    const ahead = jobsAhead(job, live);
    return [ahead > 0 ? t("jobs.queued", { count: ahead }) : stageWords(job), etaWords(job)].filter(Boolean).join(" · ");
  }
  return [jobWords(job), etaWords(job)].filter(Boolean).join(" · ");
}

export interface ChipText {
  /** Nothing runs or waits. */
  idle: boolean;
  text: string;
}

/** The text of the global chip: the job that runs (else the first in the queue) with its time, and how many more wait. */
export function chipOf(jobs: readonly JobRecord[]): ChipText {
  const live = liveJobs(jobs);
  const head = live[0];
  if (!head) return { idle: true, text: t("jobs.idle") };
  const words = head.kind === "render" ? t("jobs.chip.render", { stage: jobWords(head) }) : jobWords(head);
  const waiting = live.length - 1;
  return { idle: false, text: [words, etaWords(head), waiting > 0 ? t("jobs.chip.queued", { count: waiting }) : ""].filter(Boolean).join(" · ") };
}

// The server's stream of the project's jobs (server-sent events). Each message carries `{ "jobs": JobRecord[] }`, the same list the project
// state carries, so the page can show progress as the server reports it instead of asking every 1.5 s. The polling stays as the fallback:
// when the browser has no `EventSource`, or the stream breaks, the caller goes back to asking.

import type { JobRecord } from "../../shared/project.js";

export interface JobsStream {
  /** Closes the stream; no callback is called afterwards. */
  close(): void;
}

/** The jobs of one message, or null when the data is not a `{ jobs: [...] }` of jobs (a malformed message is ignored, it never breaks the stream). */
export function parseJobsMessage(data: unknown): JobRecord[] | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const jobs = (parsed as { jobs?: unknown }).jobs;
  if (!Array.isArray(jobs)) return null;
  const sound = jobs.every((job) => job !== null && typeof job === "object" && typeof (job as JobRecord).id === "string" && typeof (job as JobRecord).kind === "string" && typeof (job as JobRecord).status === "string");
  return sound ? (jobs as JobRecord[]) : null;
}

/** Whether two job lists hold the same jobs in the same status. A change of progress, stage or timing alone is not a change here. */
export function sameJobStatuses(a: readonly JobRecord[], b: readonly JobRecord[]): boolean {
  if (a.length !== b.length) return false;
  const status = new Map(a.map((job) => [job.id, job.status]));
  return b.every((job) => status.get(job.id) === job.status);
}

/**
 * Opens the stream at `url`. `onJobs` gets the jobs of every message. When the connection breaks (`error`) the stream is closed for good and
 * `onFallback` is called once, so the caller can ask the server by itself again. Returns null, calling nothing, when the browser has no
 * `EventSource`: the caller polls from the start.
 */
export function openJobsStream(url: string, onJobs: (jobs: JobRecord[]) => void, onFallback: () => void): JobsStream | null {
  if (typeof EventSource === "undefined") return null;
  let source: EventSource;
  try {
    source = new EventSource(url);
  } catch {
    return null;
  }
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    source.close();
  };
  source.addEventListener("message", (event) => {
    if (closed) return;
    const jobs = parseJobsMessage((event as MessageEvent).data);
    if (jobs) onJobs(jobs);
  });
  source.addEventListener("error", () => {
    if (closed) return;
    close();
    onFallback();
  });
  return { close };
}

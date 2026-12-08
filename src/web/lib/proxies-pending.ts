import type { JobRecord, ProjectFile } from "../../shared/project.js";

/**
 * The picture is on its way: a job that makes the video proxies is queued or running (their own stage, or the conform on a project prepared
 * before the stages were split; a conform queues the proxies when it ends). Proxies that failed, were removed after an export or were never
 * started are not "on its way": a tile without a picture then says so.
 */
export const proxiesPending = (project: Pick<ProjectFile, "proxies">, jobs: readonly Pick<JobRecord, "kind" | "status">[]): boolean =>
  project.proxies?.status === "running" || jobs.some((job) => (job.kind === "proxies" || job.kind === "conform") && (job.status === "queued" || job.status === "running"));

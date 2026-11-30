import type { ProjectFile } from "../../shared/project.js";

export interface AutoStartInput {
  /** The server setting `POST_AUTO_PREPARE`. */
  autoPrepare: boolean;
  /** Already done once for this page: a later look never starts a second run. */
  tried: boolean;
  /** A job of the project is queued or running. */
  busy: boolean;
  lowDisk: boolean;
  project: Pick<ProjectFile, "sources" | "conform" | "transcript">;
}

/**
 * What a page that has just opened a project starts by itself, if anything: the recordings of a project that was never prepared,
 * or the transcript of one whose recordings are ready but whose transcript was never started (the page was left in between).
 * A stage that failed or was cancelled is never started again by itself: the user sees why and presses the retry.
 */
export function autoStartStage(input: AutoStartInput): "conform" | "transcribe" | null {
  if (!input.autoPrepare || input.tried || input.busy || input.lowDisk) return null;
  const { sources, conform, transcript } = input.project;
  if (sources.length === 0 || transcript.status !== "none") return null;
  if (conform.status === "none") return "conform";
  return conform.status === "done" && sources.some((source) => source.audio !== null) ? "transcribe" : null;
}

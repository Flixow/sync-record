import type { ProjectFile, ProjectOutputs } from "../../shared/project.js";

export type MissingOutput = "mix" | "transcript";

export interface Readiness {
  /** The page may call the episode ready: both stages ended and, when the server says, the files are there. */
  ready: boolean;
  /** Both stages say `done` but the server found the output unusable: what is missing. Empty otherwise. */
  missing: MissingOutput[];
}

/**
 * Whether the preparation counts as done. The statuses in project.json only say that a job ended; the server's `outputs` (when it sends them)
 * say that the preview mix and the transcript are on disk and as long as the project. A server that sends no `outputs` is judged by the
 * statuses alone, as before.
 */
export function readiness(project: ProjectFile, outputs: ProjectOutputs | undefined): Readiness {
  const hasAudio = project.sources.some((source) => source.audio !== null);
  const stagesDone = hasAudio && project.conform.status === "done" && project.transcript.status === "done";
  if (!stagesDone) return { ready: false, missing: [] };
  if (!outputs) return { ready: true, missing: [] };
  if (outputs.ready) return { ready: true, missing: [] };
  const missing: MissingOutput[] = [];
  if (!outputs.mix.ok) missing.push("mix");
  if (!outputs.transcript.ok) missing.push("transcript");
  // the server calls it not ready without naming an output: say so for both rather than show a warning that names nothing
  return { ready: false, missing: missing.length > 0 ? missing : ["mix", "transcript"] };
}

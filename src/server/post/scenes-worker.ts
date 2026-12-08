// Worker thread: the automatic scene plan of a project (reads the level tracks, runs planScenes). See layout-plan.ts `autoScenes`.

import { parentPort, workerData } from "node:worker_threads";
import type { ProjectFile } from "../../shared/project.js";
import { planScenes, type SceneParams } from "../../shared/scenes.js";
import { activityTracks } from "./layout-plan.js";
import { failureOf } from "./worker.js";

const { project, dir, params } = workerData as { project: ProjectFile; dir: string; params: SceneParams };
try {
  const tracks = await activityTracks(project, dir);
  parentPort?.postMessage({ result: tracks.length === 0 ? [] : planScenes(tracks, project.durationMs, params) });
} catch (error) {
  parentPort?.postMessage({ failed: true, ...failureOf(error) });
}

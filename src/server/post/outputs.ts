// What the preparation of a project really left on disk: the page's "the episode is ready" rests on this, not on the stage statuses of
// project.json, which only say that a job ended (S-1160: both said "done" while the page showed an empty player and transcript).

import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { OutputCheck, ProjectFile, ProjectOutputs } from "../../shared/project.js";
import type { TranscriptFile } from "../../shared/transcript.js";
import { TRANSCRIPT_FILE } from "./transcribe.js";

const run = promisify(execFile);

/** The mix is AAC: its last frame is padded (the encoder delay), on top of one video frame of rounding (conform.ts `buildMix`). */
const MIX_TOLERANCE_SEC = 0.1;

/** Measurements of files as they were, by path: a file is measured again only when its size or time changes, so a page that polls costs a `stat`. */
const measured = new Map<string, { stamp: string; value: number | null }>();
const MEASURED_KEPT = 256;

async function measureOnce(file: string, measure: () => Promise<number>): Promise<{ exists: boolean; value: number | null }> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return { exists: false, value: null };
  const stamp = `${info.size}:${info.mtimeMs}`;
  const known = measured.get(file);
  if (known?.stamp === stamp) return { exists: true, value: known.value };
  const value = await measure().then((found) => (Number.isFinite(found) ? found : null), () => null);
  measured.delete(file);
  measured.set(file, { stamp, value });
  for (const old of measured.keys()) {
    if (measured.size <= MEASURED_KEPT) break;
    measured.delete(old);
  }
  return { exists: true, value };
}

const notMade: OutputCheck = { ok: false, problem: "not_made", durationSec: null, expectedSec: null };

/** The preview mix: there, readable, and as long as the project. */
async function checkMix(project: ProjectFile, dir: string, ffprobePath: string): Promise<OutputCheck> {
  if (project.mixProxy === null) return notMade;
  const expectedSec = project.durationMs / 1000;
  const file = path.join(dir, project.mixProxy);
  const found = await measureOnce(file, async () => Number((await run(ffprobePath, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file])).stdout.trim()));
  if (!found.exists) return { ok: false, problem: "missing", durationSec: null, expectedSec };
  if (found.value === null) return { ok: false, problem: "unreadable", durationSec: null, expectedSec };
  const ok = Math.abs(found.value - expectedSec) <= 1 / project.fps + MIX_TOLERANCE_SEC;
  return { ok, problem: ok ? null : "wrong_duration", durationSec: found.value, expectedSec };
}

/** The transcript: there, parsable, with the words project.json counted when the job wrote it. */
async function checkTranscript(project: ProjectFile, dir: string): Promise<ProjectOutputs["transcript"]> {
  if (project.transcript.status !== "done") return { ...notMade, words: null };
  const found = await measureOnce(path.join(dir, TRANSCRIPT_FILE), async () => (JSON.parse(await readFile(path.join(dir, TRANSCRIPT_FILE), "utf8")) as TranscriptFile).words.length);
  if (!found.exists) return { ok: false, problem: "missing", durationSec: null, expectedSec: null, words: null };
  if (found.value === null) return { ok: false, problem: "unreadable", durationSec: null, expectedSec: null, words: null };
  const problem = found.value === project.transcript.wordCount ? null : found.value === 0 ? "empty" : "unreadable";
  return { ok: problem === null, problem, durationSec: null, expectedSec: null, words: found.value };
}

/** The outputs of the preparation as they are on disk now. */
export async function projectOutputs(project: ProjectFile, dir: string, ffprobePath: string): Promise<ProjectOutputs> {
  const [mix, transcript] = await Promise.all([checkMix(project, dir, ffprobePath), checkTranscript(project, dir)]);
  return { mix, transcript, ready: mix.ok && transcript.ok };
}

// The server's side of what the language model answered on a click (`model-results.json` next to the project): reading it, keeping a
// successful answer, switching a place between the model's kept answer and the rules, throwing one away. Nothing here calls the model; the
// file is written only by `keep*` (a successful answer to a click), `setUse` and `discard` (the person's own actions). A project nobody asked
// the model about has no such file.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Chapter } from "../../shared/chapters.js";
import { emptyResults, HOOKS_KEPT_MAX, MODEL_PLACES, type Kept, type KeptDraft, type KeptHooks, type KeptScenes, type ModelPlace, type ModelResultsFile, type ResultKey, type ResultUse } from "../../shared/model-results.js";
import { HttpError } from "../errors.js";
import { readEdl } from "./edl-store.js";
import { writeJson } from "./projects.js";
import { TRANSCRIPT_FILE } from "./transcribe.js";

/** The value each place keeps. */
interface KeptValues {
  chapters: Chapter[];
  draft: KeptDraft;
  hooks: KeptHooks;
  scenes: KeptScenes;
}

export const RESULTS_FILE = "model-results.json";

/** One change at a time per project: two answers arriving together must not overwrite each other. */
const chains = new Map<string, Promise<unknown>>();

function locked<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const next = (chains.get(dir) ?? Promise.resolve()).then(work);
  chains.set(dir, next.catch(() => undefined));
  return next;
}

const isKept = (value: unknown): boolean => typeof value === "object" && value !== null && typeof (value as Kept<unknown>).createdAtMs === "number" && typeof (value as Kept<unknown>).key === "object";

/** The stored file; an absent or unreadable one is "nothing kept". */
export async function readResults(dir: string): Promise<ModelResultsFile> {
  try {
    const file = JSON.parse(await readFile(path.join(dir, RESULTS_FILE), "utf8")) as Partial<ModelResultsFile>;
    if (file.schemaVersion !== 1) return emptyResults();
    const hooks: ModelResultsFile["hooks"] = {};
    for (const [at, kept] of Object.entries(file.hooks ?? {})) if (isKept(kept)) hooks[at] = kept;
    return { schemaVersion: 1, chapters: isKept(file.chapters) ? (file.chapters as ModelResultsFile["chapters"]) : null, draft: isKept(file.draft) ? (file.draft as ModelResultsFile["draft"]) : null, hooks, scenes: isKept(file.scenes) ? (file.scenes as ModelResultsFile["scenes"]) : null };
  } catch {
    return emptyResults();
  }
}

/** What the episode is now: the hash of the transcript file and the revision of the edit. Null when there is no transcript. */
export async function currentKey(dir: string): Promise<ResultKey | null> {
  let raw: Buffer;
  try {
    raw = await readFile(path.join(dir, TRANSCRIPT_FILE));
  } catch {
    return null;
  }
  return { transcript: createHash("sha1").update(raw).digest("hex").slice(0, 16), edlRev: (await readEdl(dir)).rev };
}

/** A short hash of a text, for telling whether the words around a frame are still the same. */
export const textBasis = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 12);

/** Applies `work` to the stored file and writes it back only when `work` returns true (something changed). */
function change(dir: string, work: (file: ModelResultsFile) => boolean): Promise<void> {
  return locked(dir, async () => {
    const file = await readResults(dir);
    if (work(file)) await writeJson(path.join(dir, RESULTS_FILE), file);
  });
}

/** Keeps a successful answer of `place`, replacing the one before; the answer is shown from now on. For hooks `at` is the frame. */
export function keep<P extends ModelPlace>(dir: string, place: P, key: ResultKey, value: KeptValues[P], at?: number): Promise<void> {
  return change(dir, (file) => {
    const entry = { createdAtMs: Date.now(), key, use: "model" as const, value };
    if (place === "hooks") {
      file.hooks[String(at)] = entry as ModelResultsFile["hooks"][string];
      // a bounded number of frames keep their ideas: the one asked for longest ago goes first
      const all = Object.entries(file.hooks).sort((a, b) => b[1].createdAtMs - a[1].createdAtMs);
      file.hooks = Object.fromEntries(all.slice(0, HOOKS_KEPT_MAX));
    } else (file as unknown as Record<string, unknown>)[place] = entry;
    return true;
  });
}

const entryOf = (file: ModelResultsFile, place: ModelPlace, at: number | undefined): Kept<unknown> | null => (place === "hooks" ? (at === undefined ? null : (file.hooks[String(at)] ?? null)) : file[place]);

/** The person's choice between the model's kept answer and the rules' result of a place. No request to the model. */
export async function setUse(dir: string, place: ModelPlace, use: ResultUse, at?: number): Promise<void> {
  let found = false;
  await change(dir, (file) => {
    const entry = entryOf(file, place, at);
    if (entry === null) return false;
    entry.use = use;
    found = true;
    return true;
  });
  if (!found) throw new HttpError(404, "nothing_kept");
}

/** Throws the kept answer of a place away: the person's own, explicit action. */
export async function discard(dir: string, place: ModelPlace, at?: number): Promise<void> {
  let found = false;
  await change(dir, (file) => {
    if (entryOf(file, place, at) === null) return false;
    found = true;
    if (place === "hooks") delete file.hooks[String(at)];
    else (file as unknown as Record<string, unknown>)[place] = null;
    return true;
  });
  if (!found) throw new HttpError(404, "nothing_kept");
}

export const isPlace = (value: unknown): value is ModelPlace => typeof value === "string" && (MODEL_PLACES as readonly string[]).includes(value);

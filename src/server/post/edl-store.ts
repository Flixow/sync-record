import { readFile } from "node:fs/promises";
import path from "node:path";
import { normalize, type Edl, type Range } from "../../shared/edl.js";
import type { ProjectFile } from "../../shared/project.js";
import { leadIn } from "../../shared/trim.js";
import { HttpError } from "../errors.js";
import { writeJson } from "./projects.js";

export const EDL_FILE = "edl.json";
export const MAX_RANGES = 20_000;

/** A cut the server made by itself (not the user): the wait before the second participant arrived. */
export interface AutoTrim {
  kind: "leadIn";
  /** The cut is [0, ms). */
  ms: number;
}

export interface EdlFile extends Edl {
  schemaVersion: 1;
  /** Counts saves; a client that saves must name the revision it started from. */
  rev: number;
  updatedAtMs: number;
  /** Set when the first revision was written by the automatic trim; kept by every later save so the page can say what was cut and offer to put it back. */
  autoTrim?: AutoTrim;
}

export async function readEdl(dir: string): Promise<EdlFile> {
  try {
    return JSON.parse(await readFile(path.join(dir, EDL_FILE), "utf8")) as EdlFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, rev: 0, updatedAtMs: 0, removed: [] };
    throw error;
  }
}

/** Checks the ranges of a request: integers, inside the timeline, not absurdly many. */
export function parseRanges(value: unknown, durationMs: number): Range[] {
  if (!Array.isArray(value) || value.length > MAX_RANGES) throw new HttpError(400, "invalid_field", { field: "removed" });
  const ranges: Range[] = value.map((item) => {
    const range = item as Partial<Range> | null;
    if (!range || !Number.isFinite(range.s) || !Number.isFinite(range.e) || (range.s as number) < 0 || (range.e as number) <= (range.s as number)) throw new HttpError(400, "invalid_field", { field: "removed" });
    return { s: range.s as number, e: range.e as number };
  });
  return normalize(ranges, durationMs);
}

const writes = new Map<string, Promise<unknown>>();

/** Saves a new list if `baseRev` is still the current revision (otherwise the client edited a stale copy). */
export function saveEdl(dir: string, baseRev: number, removed: Range[]): Promise<EdlFile> {
  const previous = writes.get(dir) ?? Promise.resolve();
  const next = previous.then(async () => {
    const current = await readEdl(dir);
    if (current.rev !== baseRev) throw new HttpError(409, "edl_conflict", { rev: current.rev });
    const file: EdlFile = { schemaVersion: 1, rev: current.rev + 1, updatedAtMs: Date.now(), removed, ...(current.autoTrim ? { autoTrim: current.autoTrim } : {}) };
    await writeJson(path.join(dir, EDL_FILE), file);
    return file;
  });
  writes.set(dir, next.catch(() => undefined));
  return next;
}

/**
 * Writes the lead-in cut as the first revision of a cut list nobody has touched. Returns the file, or null when there is nothing
 * to do: no lead-in, or the list already has a revision (a user edit is never overwritten, also not by a later conform).
 */
export function autoTrimLeadIn(dir: string, project: Pick<ProjectFile, "sources" | "durationMs">): Promise<EdlFile | null> {
  const range = leadIn(project);
  if (!range) return Promise.resolve(null);
  const previous = writes.get(dir) ?? Promise.resolve();
  const next = previous.then(async () => {
    const current = await readEdl(dir);
    if (current.rev !== 0) return null;
    const file: EdlFile = { schemaVersion: 1, rev: 1, updatedAtMs: Date.now(), removed: normalize([range], project.durationMs), autoTrim: { kind: "leadIn", ms: range.e } };
    await writeJson(path.join(dir, EDL_FILE), file);
    return file;
  });
  writes.set(dir, next.catch(() => undefined));
  return next;
}

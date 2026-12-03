import { readClips } from "./api-publish.js";
import type { ProjectStore } from "./projects.js";

/** True when the episode has shorts in work (a saved clip project): their preview and rough cuts need the editing copies. */
export async function hasShortsInWork(store: ProjectStore, sid: string): Promise<boolean> {
  return (await readClips(store.dir(sid)).catch(() => null))?.clips.some(Boolean) === true;
}

/**
 * What the retention does after an export. `keep-exports` drops the editing copies of the episode, except while the episode has
 * shorts in work: then the copies stay, so the preview of the other shorts never disappears behind a finished render.
 * A render of a short (`clip` set) never drops them.
 */
export async function dropAfterExport(store: ProjectStore, sid: string, retention: "keep-exports" | "keep-all", clip: unknown): Promise<void> {
  if (retention !== "keep-exports" || clip !== undefined) return;
  if (await hasShortsInWork(store, sid)) return;
  await store.dropIntermediates(sid, "proxies").catch(() => undefined);
}

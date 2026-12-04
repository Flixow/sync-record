// What the preview column of the Shorts step decides about the open short, without the DOM: which of "File" and "Live" it shows, and the
// words about the rendered file ("MP4 · 1080×1920 · 0:31 · 2.4 MB · rendered today at 14:32").

import type { OpenFile, OpenShort } from "./shorts-open.js";
import { getLang, t, type Lang } from "../i18n/index.js";
import { formatBytes } from "./storage-math.js";
import { formatClock } from "./time.js";

export type PreviewMode = "file" | "live";

/** The preview can show the file of this short: it has one, or it had one and the file is gone (the preview says so). */
export const hasFileView = (open: OpenShort): boolean => open.file !== null || open.state === "deleted";

/**
 * What the preview shows. With no file to show it is the live preview. Otherwise the person's own pick, and without one: the file of a
 * finished short (or the message that it is gone), the live preview of everything else (a render in progress, a short that changed).
 */
export function modeOf(open: OpenShort, picked: PreviewMode | null): PreviewMode {
  if (!hasFileView(open)) return "live";
  return picked ?? (open.state === "done" || open.state === "deleted" ? "file" : "live");
}

const dayOf = (ms: number, timeZone: string | undefined): string => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

/** "today at 14:32", "yesterday at 21:10", or "5 December at 14:32" (with the year when it is not this one), in the page's language. */
export function whenWords(atMs: number, nowMs: number, lang: Lang = getLang(), timeZone?: string): string {
  const time = new Intl.DateTimeFormat(lang, { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(atMs);
  const day = dayOf(atMs, timeZone);
  if (day === dayOf(nowMs, timeZone)) return t("sp.when.today", { time });
  if (day === dayOf(nowMs - 86_400_000, timeZone)) return t("sp.when.yesterday", { time });
  const sameYear = day.slice(0, 4) === dayOf(nowMs, timeZone).slice(0, 4);
  const date = new Intl.DateTimeFormat(lang, { timeZone, day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }) }).format(atMs);
  return t("sp.when.date", { date, time });
}

/** The line under the finished file: format, length, size and when it was rendered. */
export function fileMeta(file: OpenFile, nowMs: number, lang: Lang = getLang(), timeZone?: string): string {
  return t(file.audio ? "sp.meta.audio" : "sp.meta.video", { length: formatClock(file.durationMs), size: formatBytes(file.bytes), when: whenWords(file.createdAtMs, nowMs, lang, timeZone) });
}

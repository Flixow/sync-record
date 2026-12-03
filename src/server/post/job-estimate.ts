import { estimateConformMs, estimateRenderMs } from "../../shared/render-estimate.js";
import { NO_EFFECTS, parseEffects, type ShortEffects } from "../../shared/effects.js";
import { keptRanges, normalize } from "../../shared/edl.js";
import { presetById } from "../../shared/presets.js";
import { parseSegments, segmentsAfterEdl } from "../../shared/segments.js";
import type { Edl } from "../../shared/edl.js";

/**
 * The expected duration of a job from its request, ms, before the calibration of the server (see `Calibration`); undefined when the
 * kind has no estimate or the request cannot be read (the API validates it separately). Shown as "about 0:25" before a click and
 * used by the queue to say when a waiting job starts.
 */
export function estimateJobMs(kind: string, params: Record<string, unknown>, durationMs: number, edl: Edl): number | undefined {
  if (kind === "conform") return estimateConformMs(durationMs);
  if (kind !== "render") return undefined;
  try {
    const preset = presetById(String(params.preset));
    if (!preset) return undefined;
    const video = preset.kind === "video";
    const effects: ShortEffects = video ? parseEffects(params.effects) : NO_EFFECTS;
    let programMs: number;
    let excerpts = 1;
    if (params.segments !== undefined) {
      const pieces = segmentsAfterEdl(parseSegments(params.segments, durationMs), edl);
      programMs = pieces.reduce((sum, range) => sum + (range.e - range.s), 0);
      excerpts = Math.max(1, (params.segments as unknown[]).length);
    } else {
      const range = params.range as { s?: unknown; e?: unknown } | undefined;
      const removed = range && typeof range.s === "number" && typeof range.e === "number" ? [...edl.removed, { s: 0, e: range.s }, { s: range.e, e: durationMs }] : edl.removed;
      programMs = keptRanges({ removed: normalize(removed, durationMs) }, durationMs).reduce((sum, r) => sum + (r.e - r.s), 0);
    }
    return estimateRenderMs({ programMs, excerpts, video, pushIn: effects.pushIn, transitions: effects.transitions, progressBar: effects.progressBar, endCard: effects.endCard !== null });
  } catch {
    return undefined;
  }
}

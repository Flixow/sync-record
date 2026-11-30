// Trimming of the lead-in: the time the first person waits alone before the next one arrives. The boundary is known without
// looking at the audio: every source has its start on the project timeline (`offsetMs`), so the instant the second participant
// is in the recording is the earliest start of that participant's microphone or camera.

import type { Range } from "./edl.js";
import type { ProjectFile } from "./project.js";

export interface LeadInOptions {
  /** Kept before the second participant appears, so the host's greeting is not cut off. */
  preRollMs: number;
  /** A wait shorter than this is not worth a cut. */
  minMs: number;
}

export const DEFAULT_LEAD_IN: LeadInOptions = { preRollMs: 3000, minMs: 10_000 };

/** Where each participant is first recorded (microphone or camera; a screen share alone does not make someone present), earliest first. */
export function participantStarts(project: Pick<ProjectFile, "sources">): number[] {
  const first = new Map<string, number>();
  for (const source of project.sources) {
    if (source.kind === "screen" || !(source.hasAudio || source.hasVideo)) continue;
    const known = first.get(source.participantId);
    if (known === undefined || source.offsetMs < known) first.set(source.participantId, source.offsetMs);
  }
  return [...first.values()].sort((a, b) => a - b);
}

/**
 * The stretch from the start of the timeline to `preRollMs` before the second participant appears, or null when there is
 * only one participant or the wait is shorter than `minMs`.
 */
export function leadIn(project: Pick<ProjectFile, "sources">, options: LeadInOptions = DEFAULT_LEAD_IN): Range | null {
  const starts = participantStarts(project);
  const second = starts[1];
  if (second === undefined) return null;
  const end = Math.round(second - options.preRollMs);
  return end >= options.minMs ? { s: 0, e: end } : null;
}

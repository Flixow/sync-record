import type { ProjectFile } from "../../shared/project.js";
import type { Scene } from "../../shared/scenes.js";
import { hasStudio, lookNotices, shownCameraIds, type Span } from "../../shared/studio-scene.js";
import { t } from "../i18n/index.js";
import { formatClock } from "./time.js";

/** True when the project has a studio recording the episode can show; the look controls exist only then. */
export const projectHasStudio = (project: ProjectFile): boolean => hasStudio(project.sources);

/**
 * What the editor says about a fragment shown in the studio look (ADR 0001, D18, the gap rule): one line for each person whose studio recording
 * is missing for part of it, naming where the camera stands in. Nothing for a person the studio covers completely and nothing for a plain
 * fragment. `range` limits the fragment (a selection); without it, the scene itself.
 */
export function lookNoticeLines(project: ProjectFile, scenes: readonly Scene[], range?: Span): string[] {
  const byPerson = new Map<string, { name: string; spans: Span[]; noStudio: boolean }>();
  for (const scene of scenes) {
    if (scene.look !== "studio") continue;
    const part = { s: Math.max(scene.s, range?.s ?? scene.s), e: Math.min(scene.e, range?.e ?? scene.e) };
    if (!(part.e > part.s)) continue;
    for (const notice of lookNotices(project.sources, shownCameraIds(scene, project.sources), part, project.fps)) {
      const known = byPerson.get(notice.participantId) ?? { name: notice.name, spans: [], noStudio: true };
      known.spans.push(...notice.cameraSpans);
      known.noStudio = known.noStudio && notice.noStudio;
      byPerson.set(notice.participantId, known);
    }
  }
  return [...byPerson.values()].map((person) => {
    if (person.noStudio) return t("pj.look.notice.none", { name: person.name });
    // a gap that runs across scenes is one span
    const joined: Span[] = [];
    for (const span of [...person.spans].sort((a, b) => a.s - b.s)) {
      const last = joined[joined.length - 1];
      if (last && span.s <= last.e) last.e = Math.max(last.e, span.e);
      else joined.push({ ...span });
    }
    const spans = joined.map((span) => `${formatClock(span.s)}–${formatClock(span.e)}`);
    return t("pj.look.notice.gap", { name: person.name, spans: spans.join(", ") });
  });
}

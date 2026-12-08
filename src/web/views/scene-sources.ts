import { cardParticipantId, type LayoutSource } from "../../shared/layout.js";
import type { ProjectFile } from "../../shared/project.js";
import { segmentsOfCamera, STUDIO_PICTURE, studioLookId, studioWindow } from "../../shared/studio-scene.js";
import type { ProjectApi } from "../lib/project-api.js";
import { t } from "../i18n/index.js";
import type { PreviewSource } from "./layout-preview.js";

/** The pictures the layouts can show, named like the tracks of the recording: a camera by its owner, a screen and a name card with their kind. */
export function sceneSources(api: ProjectApi, project: ProjectFile, layoutSources: LayoutSource[]): PreviewSource[] {
  return layoutSources.map((source) => {
    const cardOf = cardParticipantId(source.id);
    if (source.kind === "card" && cardOf !== null) {
      const name = project.participants.find((participant) => participant.id === cardOf)?.name ?? cardOf;
      return { ...source, name: `${name} · ${t("rec.track.audio")}`, video: null, card: name };
    }
    const own = project.sources.find((item) => item.id === source.id);
    const owner = own ? `${own.participantName}${source.kind === "screen" ? ` · ${t("rec.track.screen")}` : ""}${own.segment > 1 ? ` #${own.segment}` : ""}` : source.id;
    return { ...source, name: owner, video: own?.video ? api.mediaUrl(own.video.file) : null, ...(own?.video?.startMs !== undefined ? { videoStartMs: own.video.startMs } : {}) };
  });
}

/**
 * The studio look of every camera that has a studio recording (ADR 0001, D18): a picture of the studio's shape made of the camera and its studio
 * segments, for the preview only. They are not a choice of the "main picture" lists; a scene asks for them with its `look`.
 */
export function studioSources(api: ProjectApi, project: ProjectFile, plain: PreviewSource[]): PreviewSource[] {
  const out: PreviewSource[] = [];
  for (const camera of plain) {
    if (camera.kind !== "camera" || camera.card !== undefined) continue;
    const segments = segmentsOfCamera(project.sources, camera.id).flatMap((segment) => {
      const window = studioWindow(segment, project.fps);
      return segment.video && window ? [{ video: api.mediaUrl(segment.video.file), ...(segment.video.startMs !== undefined ? { startMs: segment.video.startMs } : {}), s: window.s, e: window.e }] : [];
    });
    if (segments.length === 0) continue;
    out.push({ id: studioLookId(camera.id), name: `${camera.name} · ${t("pj.look.studio")}`, kind: "camera", width: STUDIO_PICTURE.width, height: STUDIO_PICTURE.height, video: camera.video, ...(camera.videoStartMs !== undefined ? { videoStartMs: camera.videoStartMs } : {}), studio: { segments } });
  }
  return out;
}

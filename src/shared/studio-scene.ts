// The studio look of an episode (ADR 0001, D18): where a person is shown as recorded in the shared studio and where the raw camera stands in.
// Pure functions over the project's sources; the browser preview, the exporter and the editor's notices all read the same answers.

import { LAYOUT_CAPACITY, type LayoutId } from "./layout.js";
import { frameMs, type ProjectSource } from "./project.js";

/** The picture of a studio recording (ADR 0001, D17). Every studio look tile is this size, whatever the raw camera is. */
export const STUDIO_PICTURE = { width: 1280, height: 720 } as const;

/** Which picture a scene shows for a person who has a studio recording. `plain` is the raw camera tile. */
export type SceneLook = "studio" | "plain";
export const SCENE_LOOKS: readonly SceneLook[] = ["studio", "plain"];

/** Id of the studio look of a camera source: a source of its own in the preview and the render, never in the project file. */
export const studioLookId = (cameraId: string): string => `${cameraId}#studio`;
export const cameraOfLookId = (id: string): string | null => (id.endsWith("#studio") ? id.slice(0, -"#studio".length) : null);

export interface Span {
  s: number;
  e: number;
}

type Timed = Pick<ProjectSource, "offsetMs" | "timelineDurationMs">;
export type StudioSegment = ProjectSource & { studio: NonNullable<ProjectSource["studio"]> };

const isSegment = (source: ProjectSource): source is StudioSegment => source.kind === "studio" && source.studio !== undefined && source.hasVideo;

/** The studio segments of the project, in timeline order. */
export function studioSegments(sources: readonly ProjectSource[]): StudioSegment[] {
  return sources.filter(isSegment).sort((a, b) => a.offsetMs - b.offsetMs || a.segment - b.segment);
}

/** The studio segments that belong to one camera source, in timeline order. */
export function segmentsOfCamera(sources: readonly ProjectSource[], cameraId: string): StudioSegment[] {
  return studioSegments(sources).filter((segment) => segment.studio.cameraId === cameraId);
}

/** True when at least one camera of the project has a studio recording to show. */
export const hasStudio = (sources: readonly ProjectSource[]): boolean => studioSegments(sources).some((segment) => segment.studio.cameraId !== null);

const overlap = (a: Timed, b: Timed): number => Math.max(0, Math.min(a.offsetMs + a.timelineDurationMs, b.offsetMs + b.timelineDurationMs) - Math.max(a.offsetMs, b.offsetMs));

/**
 * The camera recording a studio segment belongs to: of the same participant, the one recording together with it for the longest time (a take of
 * the camera holds every segment of that take). Null when none overlaps.
 */
export function cameraOfSegment(segment: Timed & Pick<ProjectSource, "participantId">, cameras: readonly (Timed & Pick<ProjectSource, "id" | "participantId">)[]): string | null {
  let best: string | null = null;
  let bestOverlap = 0;
  for (const camera of cameras) {
    if (camera.participantId !== segment.participantId) continue;
    const together = overlap(segment, camera);
    if (together > bestOverlap) {
      best = camera.id;
      bestOverlap = together;
    }
  }
  return best;
}

/** A studio file that the client placed against its camera file is believed as long as that is within this many ms of where its start time puts it. */
export const MAX_PLACEMENT_DISAGREEMENT_MS = 3000;

/**
 * Where a studio segment starts on the project timeline, ms. The client says how far into the camera file the first frame of the studio file lies
 * (`cameraOffsetMs`, on the camera's clock, from the timestamps of the two frames), which is exact where the start times of the two recordings are not
 * (each is the instant of the recorder's start event, which comes a different time after its first frame). The camera file is shown from `camera.offsetMs`
 * at `camera.rate`, and the studio file follows the same clock, so the studio file begins `cameraOffsetMs / rate` after the camera file does.
 * Without that figure, or when it is far from where the start times put the segment (a stale or wrong figure), the start time stands (`startedAtMs`).
 */
export function studioOffsetMs(camera: Pick<ProjectSource, "offsetMs" | "rate">, cameraOffsetMs: number | undefined, startedAtMs: number): number {
  if (cameraOffsetMs === undefined || !(camera.rate > 0)) return startedAtMs;
  const placed = camera.offsetMs + cameraOffsetMs / camera.rate;
  return Math.abs(placed - startedAtMs) <= MAX_PLACEMENT_DISAGREEMENT_MS ? Math.round(placed * 1000) / 1000 : startedAtMs;
}

/**
 * Where a studio segment is shown, on the project timeline, in ms on the frame grid. The proxies and the render put a segment on the
 * timeline by rounding its start and end to a frame, and the first and last frame of a variable frame rate recording are the least
 * certain: one frame is taken off each end so a studio picture never shows black or a repeated frame, the camera stands in for it. Null when nothing is left.
 */
export function studioWindow(segment: Timed, fps: number): Span | null {
  const frame = frameMs(fps);
  const s = (Math.ceil(segment.offsetMs / frame - 1e-6) + 1) * frame;
  const e = (Math.floor((segment.offsetMs + segment.timelineDurationMs) / frame + 1e-6) - 2) * frame;
  return e > s ? { s, e } : null;
}

/** A stretch where the camera stands in for the studio is only worth a notice from this long: the frame or two a window gives up at each end of a segment are not a gap. */
export const NOTICE_MIN_MS = 500;

export interface LookSpan extends Span {
  /** What the person is shown as in this stretch: the studio recording, or the raw camera because there is none. */
  via: "studio" | "camera";
}

/**
 * How one camera's person is shown across `range`: studio stretches where a segment covers it, camera stretches elsewhere, in order, without
 * gaps, clipped to the camera's own recording (before and after it there is no picture to talk about).
 */
export function lookSpans(camera: Timed, segments: readonly Timed[], range: Span, fps: number): LookSpan[] {
  const from = Math.max(range.s, camera.offsetMs);
  const to = Math.min(range.e, camera.offsetMs + camera.timelineDurationMs);
  if (!(to > from)) return [];
  const covered: Span[] = [];
  for (const segment of segments) {
    const window = studioWindow(segment, fps);
    if (!window) continue;
    const s = Math.max(window.s, from);
    const e = Math.min(window.e, to);
    if (e > s) covered.push({ s, e });
  }
  covered.sort((a, b) => a.s - b.s);
  const out: LookSpan[] = [];
  const push = (span: LookSpan): void => {
    const last = out[out.length - 1];
    if (last && last.via === span.via && last.e >= span.s) last.e = Math.max(last.e, span.e);
    else out.push(span);
  };
  let at = from;
  for (const span of covered) {
    if (span.s > at) push({ s: at, e: span.s, via: "camera" });
    push({ s: Math.max(span.s, at), e: span.e, via: "studio" });
    at = Math.max(at, span.e);
  }
  if (at < to) push({ s: at, e: to, via: "camera" });
  return out;
}

/** What the editor tells about one fragment in studio look: the people shown as recorded in the studio, and for whom the camera stands in (for how long). */
export interface LookNotice {
  participantId: string;
  name: string;
  /** Camera stretches inside the fragment (ms each); empty when the studio recording covers the person for all of it. */
  cameraSpans: Span[];
  /** No studio recording at all for this person in the fragment: only the camera is shown. */
  noStudio: boolean;
}

/**
 * The notices of a fragment: for each camera in `cameraIds` (those the scene shows) the stretches where its studio recording is missing.
 * A person with no studio segment at all is `noStudio`. A person fully covered gives no notice.
 */
export function lookNotices(sources: readonly ProjectSource[], cameraIds: readonly string[], range: Span, fps: number): LookNotice[] {
  const notices: LookNotice[] = [];
  for (const id of cameraIds) {
    const camera = sources.find((source) => source.id === id && source.kind === "camera");
    if (!camera) continue;
    const spans = lookSpans(camera, segmentsOfCamera(sources, id), range, fps);
    if (spans.length === 0) continue;
    const cameraSpans = spans.filter((span) => span.via === "camera").filter((span) => span.e - span.s >= NOTICE_MIN_MS).map(({ s, e }) => ({ s, e }));
    if (cameraSpans.length === 0) continue;
    notices.push({ participantId: camera.participantId, name: camera.participantName, cameraSpans, noStudio: spans.every((span) => span.via === "camera") && segmentsOfCamera(sources, id).length === 0 });
  }
  return notices;
}

/**
 * The cameras a scene actually draws, in order: what its layout holds of its sources (a solo scene draws one picture, whatever else is listed).
 * A screen with a camera draws that screen and the first camera; with no screen the cameras are laid out like a grid.
 */
export function shownCameraIds(scene: { layout: LayoutId; sources: readonly string[] }, sources: readonly ProjectSource[]): string[] {
  const isCamera = (id: string): boolean => sources.some((source) => source.id === id && source.kind === "camera");
  const hasScreen = scene.sources.some((id) => sources.some((source) => source.id === id && source.kind === "screen"));
  if (scene.layout === "screen-camera") {
    const cameras = scene.sources.filter(isCamera);
    return hasScreen ? cameras.slice(0, 1) : cameras.slice(0, LAYOUT_CAPACITY.grid);
  }
  return scene.sources.slice(0, LAYOUT_CAPACITY[scene.layout]).filter(isCamera);
}

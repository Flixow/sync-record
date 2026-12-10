import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { cameraOfSegment, studioOffsetMs } from "../../shared/studio-scene.js";
import { estimateDrift, recordedEndMs } from "../../shared/drift.js";
import { ID_PATTERN, type Manifest, type ManifestTrack } from "../../shared/protocol.js";
import { DEFAULT_FPS, EMPTY_TRANSCRIPT, PROJECT_SCHEMA_VERSION, type ProjectFile, type ProjectHighlight, type ProjectSource } from "../../shared/project.js";
import { explainStarts, type StartNote } from "../../shared/start-notes.js";
import type { Config } from "../config.js";
import { HttpError } from "../errors.js";
import type { Storage } from "../storage/index.js";

const run = promisify(execFile);

interface Probe {
  durationSec: number;
  hasAudio: boolean;
  hasVideo: boolean;
  width: number | null;
  height: number | null;
}

export async function probeMedia(ffprobePath: string, file: string): Promise<Probe> {
  const { stdout } = await run(ffprobePath, ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file]);
  const parsed = JSON.parse(stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number }[] };
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const durationSec = Number(parsed.format?.duration);
  return {
    durationSec: Number.isFinite(durationSec) ? durationSec : 0,
    hasAudio: streams.some((stream) => stream.codec_type === "audio"),
    hasVideo: video !== undefined,
    width: video?.width ?? null,
    height: video?.height ?? null,
  };
}

/** Atomic JSON write (temp file, then rename). The temp name is unique per call: concurrent writers of one file must never share it. */
export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await writeFile(temp, JSON.stringify(value, null, 2));
  await rename(temp, file);
}

/** Highlights flagged by participants, placed on the project timeline. The same press is stored on each of the participant's tracks, so it is listed once. */
function highlightsOf(manifest: Manifest, origin: number): ProjectHighlight[] {
  const seen = new Set<string>();
  const list: ProjectHighlight[] = [];
  for (const participant of manifest.participants) {
    for (const track of participant.tracks) {
      for (const marker of track.markers) {
        const key = `${participant.participantId}:${marker.id}`;
        if (marker.kind !== "highlight" || seen.has(key)) continue;
        seen.add(key);
        list.push({ id: key, atMs: Math.max(0, Math.round(marker.atServerMsEstimated - origin)), participantId: participant.participantId, participantName: participant.displayName });
      }
    }
  }
  return list.sort((a, b) => a.atMs - b.atMs);
}

/** Projects live in the post directory: `<dir>/<sessionId>/project.json` plus conformed media, proxies and exports. */
export class ProjectStore {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly config: Config,
    private readonly storage: Storage,
  ) {}

  dir(sid: string): string {
    if (!ID_PATTERN.test(sid)) throw new HttpError(400, "invalid_field", { field: "sessionId" });
    return path.join(this.config.post.dir, sid);
  }

  async get(sid: string): Promise<ProjectFile | null> {
    try {
      return JSON.parse(await readFile(path.join(this.dir(sid), "project.json"), "utf8")) as ProjectFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async require(sid: string): Promise<ProjectFile> {
    const project = await this.get(sid);
    if (!project) throw new HttpError(404, "project_not_found");
    return project;
  }

  /** Serialises read-modify-write cycles of one project. */
  async update(sid: string, change: (project: ProjectFile) => void | Promise<void>): Promise<ProjectFile> {
    const previous = this.locks.get(sid) ?? Promise.resolve();
    const next = previous.then(async () => {
      const project = await this.require(sid);
      await change(project);
      project.updatedAtMs = Date.now();
      await writeJson(path.join(this.dir(sid), "project.json"), project);
      return project;
    });
    this.locks.set(sid, next.catch(() => undefined));
    return next;
  }

  /**
   * Why recordings of this project start later than the first one, from the session manifest as it is now. Derived on every read, so projects
   * made before this existed have it too. A missing or unreadable manifest (storage cleaned up) gives no notes: the plain offsets stay.
   */
  async startNotes(project: ProjectFile): Promise<StartNote[]> {
    try {
      const raw = await this.storage.get(`session/${project.id}/manifest.json`);
      if (!raw) return [];
      const manifest = JSON.parse(raw.toString("utf8")) as Manifest;
      return explainStarts({ manifest, originServerMs: project.originServerMs, sources: project.sources });
    } catch {
      return [];
    }
  }

  /** Builds the project of an ended session from its manifest. Returns the existing project when there is one. */
  async create(sid: string): Promise<ProjectFile> {
    const existing = await this.get(sid);
    if (existing) return existing;
    const raw = await this.storage.get(`session/${sid}/manifest.json`);
    if (!raw) throw new HttpError(409, "session_not_ended");
    const manifest = JSON.parse(raw.toString("utf8")) as Manifest;
    if (manifest.endedAtServerMs === null) throw new HttpError(409, "session_not_ended");
    // A studio track is an addition beside the raw camera track (ADR 0001, D17, D18): it becomes a source of the project like the others and is
    // waited for like them, so the project is complete when it is made. One that failed is skipped, and the camera shows in its place.
    const tracks = manifest.participants.flatMap((participant) => participant.tracks.map((track) => ({ participant, track })));
    if (tracks.some(({ track }) => track.status === "receiving" || track.status === "pending")) throw new HttpError(409, "tracks_pending");
    const usable = tracks.filter(({ track }) => track.status === "ok" && track.file !== null);
    if (usable.length === 0) throw new HttpError(409, "no_tracks");
    return this.fromManifest(manifest, usable);
  }

  private async fromManifest(manifest: Manifest, usable: { participant: Manifest["participants"][number]; track: ManifestTrack }[]): Promise<ProjectFile> {
    const sid = manifest.sessionId;
    const drafts: { source: ProjectSource; startServerMs: number }[] = [];
    const studioDrafts: { source: ProjectSource; startServerMs: number; studio: NonNullable<ManifestTrack["studio"]> }[] = [];
    for (const { participant, track } of usable) {
      const sourceKey = `session/${sid}/${participant.participantId}/${track.file}`;
      const local = await this.localSource(sid, sourceKey, track.trackId);
      const probe = await probeMedia(this.config.ffprobePath, local);
      if (probe.durationSec <= 0) continue;
      if (track.kind === "studio") {
        // a studio recording follows the clock of the camera it was made from: its drift is the camera's (set below), never a measurement of its own,
        // because the container length of a variable frame rate recording is only good to about a frame
        if (!track.studio || !probe.hasVideo) continue;
        studioDrafts.push({
          startServerMs: track.startServerMsEstimated,
          studio: track.studio,
          source: {
            id: track.trackId,
            participantId: participant.participantId,
            participantName: participant.displayName,
            kind: "studio",
            segment: track.segment,
            sourceKey,
            offsetMs: 0,
            mediaDurationSec: probe.durationSec,
            rate: 1,
            driftPpm: 0,
            driftApplied: false,
            driftNote: null,
            timelineDurationMs: probe.durationSec * 1000,
            hasAudio: false,
            hasVideo: true,
            width: probe.width,
            height: probe.height,
            audio: null,
            video: null,
          },
        });
        continue;
      }
      const drift = estimateDrift({
        startClientMs: track.startClientMs,
        endClientMs: recordedEndMs(track.endClientMs, track.lastSampleClientMs),
        mediaDurationSec: probe.durationSec,
        samples: track.clock.samples,
      });
      drafts.push({
        startServerMs: track.startServerMsEstimated,
        source: {
          id: track.trackId,
          participantId: participant.participantId,
          participantName: participant.displayName,
          kind: track.kind,
          segment: track.segment,
          sourceKey,
          offsetMs: 0,
          mediaDurationSec: probe.durationSec,
          rate: drift.rate,
          driftPpm: drift.ppm,
          driftApplied: drift.applied,
          driftNote: drift.note,
          timelineDurationMs: (probe.durationSec / drift.rate) * 1000,
          hasAudio: probe.hasAudio,
          hasVideo: probe.hasVideo,
          width: probe.width,
          height: probe.height,
          audio: null,
          video: null,
        },
      });
    }
    if (drafts.length === 0) throw new HttpError(409, "no_tracks");
    const origin = Math.min(...drafts.map((draft) => draft.startServerMs));
    for (const draft of drafts) draft.source.offsetMs = Math.round((draft.startServerMs - origin) * 1000) / 1000;
    const cameras = drafts.filter((draft) => draft.source.kind === "camera").map((draft) => draft.source);
    for (const draft of studioDrafts) {
      const offsetMs = Math.round((draft.startServerMs - origin) * 1000) / 1000;
      if (offsetMs < 0) continue;
      draft.source.offsetMs = offsetMs;
      const cameraId = cameraOfSegment(draft.source, cameras);
      const camera = cameras.find((candidate) => candidate.id === cameraId);
      if (camera) {
        // placed by its first frame against the camera's first frame when the client could tell, else by its start event (the camera, and the choice of it, by the latter)
        draft.source.offsetMs = studioOffsetMs(camera, draft.studio.cameraOffsetMs, offsetMs);
        draft.source.rate = camera.rate;
        draft.source.driftPpm = camera.driftPpm;
        draft.source.driftApplied = camera.driftApplied;
        draft.source.timelineDurationMs = (draft.source.mediaDurationSec / camera.rate) * 1000;
      }
      draft.source.studio = { id: draft.studio.id, seat: draft.studio.seat, cameraId };
      drafts.push({ source: draft.source, startServerMs: draft.startServerMs });
    }
    const now = Date.now();
    const project: ProjectFile = {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: sid,
      createdAtMs: now,
      updatedAtMs: now,
      fps: DEFAULT_FPS,
      originServerMs: origin,
      // the length of the episode is that of the camera, microphone and screen recordings: a studio picture never makes it longer
      durationMs: Math.max(...drafts.filter((draft) => draft.source.kind !== "studio").map((draft) => draft.source.offsetMs + draft.source.timelineDurationMs)),
      participants: manifest.participants.map((participant) => ({ id: participant.participantId, name: participant.displayName, host: participant.host })),
      sources: drafts.map((draft) => draft.source),
      conform: { status: "none", atMs: null, error: null, wallMs: null },
      mixProxy: null,
      highlights: highlightsOf(manifest, origin),
      transcript: { ...EMPTY_TRANSCRIPT },
    };
    await writeJson(path.join(this.dir(sid), "project.json"), project);
    return project;
  }

  /** Absolute path of an original track. A remote storage driver downloads it into the project first. */
  async localSource(sid: string, sourceKey: string, id: string): Promise<string> {
    if (this.storage.localPath) return this.storage.localPath(sourceKey);
    // the copy keeps the extension of the source: a track is .webm or .mkv depending on its codec
    const target = path.join(this.dir(sid), "src", `${id}${path.extname(sourceKey)}`);
    if (await stat(target).then(() => true, () => false)) return target;
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.part`;
    await pipeline(await this.storage.readStream(sourceKey), createWriteStream(temp));
    await rename(temp, target);
    return target;
  }

  /** Deletes proxies, conformed audio and peaks (everything the conform job can rebuild), and the rough cuts of shorts that are made from the proxies. Exports and the project file stay. */
  async dropIntermediates(sid: string, only: "proxies" | "all"): Promise<void> {
    const base = this.dir(sid);
    for (const name of only === "proxies" ? ["proxies", "previews"] : ["proxies", "conformed", "peaks", "levels", "src", "previews"]) {
      await rm(path.join(base, name), { recursive: true, force: true });
    }
    await this.update(sid, (project) => {
      for (const source of project.sources) {
        if (source.video) source.video = null;
        if (only === "all" && source.audio) source.audio = null;
      }
      project.mixProxy = null;
      project.conform = { status: "none", atMs: null, error: null, wallMs: null };
      // the video proxies were dropped with the mix (both live in proxies/): the next preparation makes them again
      if (project.proxies) project.proxies = { status: "none", atMs: null, error: null, wallMs: null };
    });
  }
}

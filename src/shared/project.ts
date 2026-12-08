// The project model of post-production. One project exists per session; every edit, render and clip derives from it.

import type { StudioId, TrackKind } from "./protocol.js";
import type { StartNote } from "./start-notes.js";

export const PROJECT_SCHEMA_VERSION = 1;
/** Constant frame rate every proxy and render is conformed to. */
export const DEFAULT_FPS = 30;
export const PROXY_HEIGHT = 480;
export const PEAKS_PER_SECOND = 100;
/** Length of one frame of the level track, in ms. */
export const LEVEL_FRAME_MS = 20;
export const LEVEL_FLOOR_DB = -100;
export const CONFORM_SAMPLE_RATE = 48_000;

export interface SourceAudio {
  /**
   * Path relative to the project directory: a mono FLAC on the project timeline. Its first sample sits at project time `startMs`; it holds the
   * recording only, never padding (a consumer that needs the whole timeline delays it by `startMs` and pads it itself).
   */
  file: string;
  /**
   * Project time (ms) of the file's first sample. Absent: 0, a file made before the conform stopped padding (it starts at project time 0 and
   * runs to the project length).
   */
  startMs?: number;
  /** Path of the waveform peaks (one unsigned byte per 10 ms, 0..255), on the whole project timeline (zero before and after the recording). */
  peaks: string;
  /** Path of the level track: one signed byte per 20 ms, the RMS level in dBFS (-100 is silence), on the whole project timeline. */
  levels: string;
}

export interface SourceVideo {
  /**
   * Path relative to the project directory: a constant-frame-rate H.264 proxy. Its time 0 is project time `startMs`; it holds the recording only,
   * never black frames in front (a player seeks it to `projectMs - startMs` and shows nothing before `startMs`).
   */
  file: string;
  /** Project time (ms) of the proxy's time 0. Absent: 0, a proxy made before the conform stopped padding (black frames up to the recording's start). */
  startMs?: number;
  width: number;
  height: number;
  fps: number;
}

/** Project time (ms) at which a conformed audio file or a video proxy starts. */
export const mediaStartMs = (media: { startMs?: number } | null | undefined): number => media?.startMs ?? 0;

export interface ProjectSource {
  /** The track id declared by the recording client. */
  id: string;
  participantId: string;
  participantName: string;
  kind: TrackKind;
  segment: number;
  /** Storage key of the remuxed original, relative to the storage root. */
  sourceKey: string;
  /** Where the first sample of this source lands on the project timeline, in ms (0 is the earliest track). */
  offsetMs: number;
  /** Duration of the original file, in seconds. */
  mediaDurationSec: number;
  /** Media seconds per timeline second. 1 means no drift correction. */
  rate: number;
  driftPpm: number;
  driftApplied: boolean;
  /** Why a measured drift was not applied, or other facts about the estimate; null when nothing to say. */
  driftNote: string | null;
  /** Length on the timeline after the drift correction, in ms. */
  timelineDurationMs: number;
  hasAudio: boolean;
  hasVideo: boolean;
  width: number | null;
  height: number | null;
  audio: SourceAudio | null;
  video: SourceVideo | null;
  /**
   * A studio segment only (`kind: "studio"`, ADR 0001 D17 and D18): the studio and seat the picture shows, and the camera source of the same
   * person and take it belongs to (null when no camera recording overlaps it, so no scene can use it). Absent on every other source.
   */
  studio?: ProjectStudio;
}

export interface ProjectStudio {
  id: StudioId;
  seat: number;
  cameraId: string | null;
}

export type ConformStatus = "none" | "running" | "done" | "failed";

export interface ConformState {
  status: ConformStatus;
  atMs: number | null;
  error: string | null;
  /** Measurements of the last run. */
  wallMs: number | null;
}

export interface ProjectHighlight {
  id: string;
  /** Position on the project timeline, in ms. */
  atMs: number;
  participantId: string;
  participantName: string;
}

export interface TranscriptState {
  status: "none" | "running" | "done" | "failed";
  lang: string | null;
  engine: string | null;
  model: string | null;
  wordCount: number;
  atMs: number | null;
  wallMs: number | null;
  error: string | null;
}

export interface ProjectParticipant {
  id: string;
  name: string;
  host: boolean;
}

export interface ProjectFile {
  schemaVersion: number;
  id: string;
  createdAtMs: number;
  updatedAtMs: number;
  fps: number;
  /** Server clock instant (ms) that project time 0 corresponds to. */
  originServerMs: number;
  /** Length of the whole timeline in ms (the end of the latest source). */
  durationMs: number;
  participants: ProjectParticipant[];
  sources: ProjectSource[];
  /** The audio stage: every microphone on the timeline as FLAC with its peaks and levels, and the preview mix. */
  conform: ConformState;
  /**
   * The video stage: the 480p proxies of the cameras and screens, made by their own job (`proxies`) after the audio stage, so the transcript
   * does not wait for them. Absent on a project prepared before the stages were split: there the conform made the proxies too.
   */
  proxies?: ConformState;
  /** Path of the mixed audio proxy (relative to the project directory), once built. */
  mixProxy: string | null;
  /** Moments participants flagged while recording (key M). */
  highlights: ProjectHighlight[];
  transcript: TranscriptState;
  /** Why recordings start later than the first one, derived from the session manifest when the project is served; never written to project.json. */
  startNotes?: StartNote[];
}

/** Why an output of the preparation is not usable. */
export type OutputProblem = "not_made" | "missing" | "unreadable" | "wrong_duration" | "empty";

/** What the server found on disk for one output, when the project was served. */
export interface OutputCheck {
  ok: boolean;
  /** Null when `ok`. `not_made`: the stage has not written it yet (no failure). */
  problem: OutputProblem | null;
  /** What the file measures (the mix: seconds of audio; the transcript: null). */
  durationSec: number | null;
  /** What it should measure (the mix: the project length). */
  expectedSec: number | null;
}

/**
 * The outputs of the preparation as the server verified them on disk (`GET /project`): the preview mix exists and is as long as the project,
 * the transcript exists and parses with as many words as the project says. `ready` is what the page may call "the episode is ready"; the stage
 * statuses in project.json only say a job ended.
 */
export interface ProjectOutputs {
  mix: OutputCheck;
  transcript: OutputCheck & { words: number | null };
  ready: boolean;
}

export const EMPTY_TRANSCRIPT: TranscriptState = { status: "none", lang: null, engine: null, model: null, wordCount: 0, atMs: null, wallMs: null, error: null };

export interface JobRecord {
  id: string;
  sid: string;
  kind: string;
  params: Record<string, unknown>;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  /** 0..1 */
  progress: number;
  stage: string | null;
  error: string | null;
  /** The class of the failure, when the job knows one (a stable word such as `worker_absent`); absent for the older kinds and for a job that did not fail. */
  reason?: string;
  attempts: number;
  /** Process group of the child currently running for this job. */
  pid: number | null;
  createdAtMs: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
  result: Record<string, unknown> | null;
  /** Expected duration of the whole job in ms, set when the job is queued (see `src/shared/render-estimate.ts`); absent for a job of a kind the server cannot estimate. */
  estimateMs?: number;
  /** Wall time the job spent in each stage that has ended, ms (telemetry; the stage that runs now is not in it). */
  stageMs?: Record<string, number>;
  /** When the current stage began (epoch ms); null before the first stage. */
  stageStartedAtMs?: number | null;
  /** Added by the server when the jobs are listed; never stored. */
  timing?: JobTiming;
}

/** What the page shows about the time of a job: how long is left, when a queued job starts, and how many jobs are ahead of it. */
export interface JobTiming {
  /** A running job: ms left, from the speed of this job (null while there is no basis, e.g. before the first stage ends). A queued job: its whole estimate. Null: unknown. */
  remainingMs: number | null;
  /** A queued job: ms until it starts (the remaining time of what runs plus the estimates of what is ahead); null: unknown. Null for a job that is not queued. */
  startsInMs: number | null;
  /** The jobs of any session that run or wait ahead of this one. */
  queueAhead: number;
}

/** Frame duration in ms for a constant frame rate. */
export const frameMs = (fps: number): number => 1000 / fps;

// The studio of one participant: keeps a pipeline running while the studio is on and there is a camera, hands the call the studio
// picture, hands the recording side an output of its own, and steps the studio down when the computer cannot carry it
// (studio-fallback.ts). It never touches the raw camera track: the pipeline reads a clone, and the studio recording is a second
// recorder of the room's, not a change of the first (ADR 0001, D17).

import type { StudioFallback, StudioId, StudioTrackInfo } from "../../shared/protocol.js";
import { initialFallback, onFault, onRetry, onSample, studioInCall, studioRecordingFps, toReport, type FallbackState, type LoadSample } from "./studio-fallback.js";
import { seatPictureUrl } from "./studio-assets.js";
import type { StudioEngine, StudioEngineFactory } from "./studio-pipeline.js";
import type { StudioFrameStats } from "./studio-messages.js";
import type { FirstFrame } from "./studio-anchor.js";

export interface StudioInput {
  studio: StudioId | null;
  seat: number;
  /** The live raw camera track of this participant, or null (no camera, or it is switched off). */
  camera: MediaStreamTrack | null;
  /** A take is recording on this device: only then is a studio recording wanted. */
  recording: boolean;
}

export interface StudioDeps {
  /** Makes the engine; absent or returning null means the browser cannot run the studio. */
  factory: StudioEngineFactory | undefined;
  now: () => number;
  /** Share of the last window the main thread was blocked (0 to 1); 0 when it cannot be told. */
  mainBusy?: () => number;
  /** Something the room shows changed. */
  onChange: () => void;
}

/** What the call is to send for the camera while the studio runs: a key that names it, and the track to clone. */
export interface StudioCallWish {
  key: string;
  track: MediaStreamTrack;
}

/** The studio track to record, and the studio and seat it shows. */
export interface StudioRecordingWish {
  track: MediaStreamTrack;
  info: StudioTrackInfo;
  /** Call before the recorder starts, so that no frame reaches it before it runs; resolves when the track is clear of frames that were already on their way. */
  arm: () => Promise<void>;
  /** Call right after the recorder was started, with the call time of the camera recording it goes beside; resolves with what is known of the first frame of its file (null: place it by its start event). */
  begin: (cameraCallMs: number | null) => Promise<FirstFrame | null>;
}
export class StudioController {
  private engine: StudioEngine | null = null;
  /** Counts the pipelines made, so that the call republishes when a new one replaces a stopped one. */
  private generation = 0;
  private state: FallbackState;
  private input: StudioInput = { studio: null, seat: 0, camera: null, recording: false };
  private picture = "";
  private sourceId = "";
  private recordingTrack: MediaStreamTrack | null = null;
  private recordingInfo: StudioTrackInfo | null = null;
  private lastEvery = 1;
  /** The last reading of the worker, for the room's own display and the measurements. */
  stats: StudioFrameStats | null = null;

  constructor(private readonly deps: StudioDeps) {
    this.state = initialFallback(deps.now());
  }

  /** Where the studio stands now: the level it runs at and why it is below full. */
  get fallback(): StudioFallback | null {
    return toReport(this.state);
  }

  get level(): FallbackState["level"] {
    return this.state.level;
  }

  /** True while there is a pipeline whose model is loaded. */
  get running(): boolean {
    return this.engine?.ready === true;
  }

  /** The studio picture to publish in the call, while the studio works for the call. Null: publish the raw camera. */
  callWish(): StudioCallWish | null {
    const engine = this.engine;
    if (!engine?.ready || !studioInCall(this.state.level)) return null;
    return { key: `studio:${this.generation}`, track: engine.callTrack };
  }

  /** The studio track to record and the studio and seat it shows, while a studio recording is wanted and possible. Null otherwise. */
  recording(): StudioRecordingWish | null {
    const engine = this.engine;
    if (!engine || !this.recordingTrack || !this.recordingInfo) return null;
    return { track: this.recordingTrack, info: this.recordingInfo, arm: () => engine.armRecording(), begin: (cameraCallMs) => engine.beginRecording(cameraCallMs) };
  }

  /** The raw camera recorder was called at this instant: the pipeline, if there is one, notes which camera frame that recording began with. */
  noteCameraStart(atClientMs: number): void {
    this.engine?.noteCameraStart(atClientMs);
  }

  /** Brings the pipeline in line with what the room wants now. Cheap when nothing changed. */
  update(input: StudioInput): void {
    this.input = input;
    if (input.studio === null) {
      this.stop();
      this.state = initialFallback(this.deps.now());
      return;
    }
    if (this.state.level === "call-off") {
      this.stop(); // the pipeline is off at this level; the state says why until a retry
      return;
    }
    if (input.camera === null) {
      // The camera is gone for a moment (a take ended and the devices reopen): the studio stays wanted, so the fallback level and the
      // loaded model stay. The source stays too: the pipeline's clone of the camera goes on delivering, so the picture does not stop between
      // takes, and a new track of the same camera joins it when it comes back instead of restarting the source (`StudioPipeline.setSource`).
      // A camera that is really gone ends the clone, and the worker stops reading it by itself.
      return;
    }
    if (!this.engine) this.start();
    const engine = this.engine;
    if (!engine) return;
    const picture = `${input.studio}:${input.seat}`;
    if (picture !== this.picture) {
      this.picture = picture;
      engine.setBackground(input.studio === null ? null : seatPictureUrl(input.studio, input.seat));
    }
    const camera = input.camera;
    const sourceId = camera ? `${camera.id}:${camera.readyState}` : "";
    if (sourceId !== this.sourceId) {
      this.sourceId = sourceId;
      engine.setSource(camera?.readyState === "live" ? camera : null);
    }
    this.syncRecording(engine);
  }

  /** The participant asks for the studio again after it fell back: a fresh pipeline, full level. */
  retry(): void {
    this.stop();
    this.state = onRetry(this.deps.now());
    this.deps.onChange();
  }

  /**
   * The camera is let go for good (the conversation was left, the room is closed): the pipeline and its clone of the camera end now.
   * `update` keeps that clone across the gap between two takes on purpose; this is not that gap, and a clone that lives on keeps the
   * camera light lit after its source track was stopped (S-1218).
   */
  release(): void {
    this.stop();
  }

  dispose(): void {
    this.stop();
  }

  private start(): void {
    this.generation += 1;
    const engine = this.deps.factory?.({
      onReady: () => this.deps.onChange(),
      onStats: (stats) => this.onStats(stats),
      onFault: (reason) => {
        this.stop();
        this.state = onFault(this.state, reason, this.deps.now());
        this.deps.onChange();
      },
    });
    if (!engine) {
      this.state = onFault(this.state, "unsupported", this.deps.now());
      this.deps.onChange();
      return;
    }
    this.engine = engine;
    this.picture = "";
    this.sourceId = "";
  }

  private stop(): void {
    this.recordingTrack = null;
    this.recordingInfo = null;
    this.engine?.dispose();
    this.engine = null;
    this.picture = "";
    this.sourceId = "";
    this.stats = null;
  }

  private onStats(stats: StudioFrameStats): void {
    this.stats = stats;
    const seen = stats.framesIn + stats.gapDropped;
    const sample: LoadSample = {
      atMs: this.deps.now(),
      workerBusy: stats.workerBusy,
      dropped: seen > 0 ? stats.gapDropped / seen : 0,
      mainBusy: this.deps.mainBusy?.() ?? 0,
    };
    const before = this.state.level;
    this.state = onSample(this.state, sample);
    if (this.state.level !== before) {
      if (this.state.level === "call-off") this.stop();
      else if (this.engine) this.syncRecording(this.engine);
    }
    this.deps.onChange();
  }

  /** Opens, re-rates or closes the output of the studio recording to match the level and the room's wish. */
  private syncRecording(engine: StudioEngine): void {
    const fps = studioRecordingFps(this.state.level);
    const want = this.input.recording && fps > 0 && engine.ready && this.input.studio !== null;
    if (!want) {
      if (this.recordingTrack) engine.closeRecording();
      this.recordingTrack = null;
      this.recordingInfo = null;
      return;
    }
    const every = fps >= 30 ? 1 : Math.max(1, Math.round(30 / fps));
    if (!this.recordingTrack) {
      this.recordingTrack = engine.openRecording(every);
      this.lastEvery = every;
    } else if (every !== this.lastEvery) {
      engine.setRecordingEvery(every);
      this.lastEvery = every;
    }
    if (this.input.studio !== null) this.recordingInfo = { id: this.input.studio, seat: this.input.seat };
  }
}

/** Share of the time the main thread was blocked by long tasks (50 ms and more) between two reads. Browser only; a browser without the observer reads 0. */
export class MainThreadMeter {
  private blockedMs = 0;
  private lastReadMs: number;
  private observer: PerformanceObserver | null = null;

  constructor(private readonly now: () => number) {
    this.lastReadMs = now();
    try {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) this.blockedMs += entry.duration;
      });
      this.observer.observe({ entryTypes: ["longtask"] });
    } catch {
      this.observer = null;
    }
  }

  read(): number {
    const at = this.now();
    const wall = at - this.lastReadMs;
    const share = wall > 0 ? Math.min(1, this.blockedMs / wall) : 0;
    this.blockedMs = 0;
    this.lastReadMs = at;
    return share;
  }

  stop(): void {
    this.observer?.disconnect();
  }
}

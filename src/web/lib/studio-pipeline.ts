// The page's side of the studio worker: hands it a clone of the camera track, a seat picture and the tracks to write the result to,
// and listens to what it reports. The camera track given to `setSource` is never read or changed here: only a clone of it is.

import type { StudioFallbackReason } from "../../shared/protocol.js";
import { MODEL_FILES } from "./studio-assets.js";
import type { FirstFrame } from "./studio-anchor.js";
import type { InsertableStreams, StudioFrameStats, ToMain, ToWorker, TrackGenerator } from "./studio-messages.js";

export interface StudioEngineEvents {
  /** The model is loaded; frames are being turned into studio pictures from now on. */
  onReady: () => void;
  onStats: (stats: StudioFrameStats) => void;
  /** The engine cannot go on (model, drawing surface, browser): it is dead and a new one has to be made to try again. */
  onFault: (reason: StudioFallbackReason, detail: string) => void;
}

/** What the studio controller needs of the pipeline; the real one is `StudioPipeline`, tests pass a fake. */
export interface StudioEngine {
  readonly ready: boolean;
  /** The studio picture as a track, for the call and the pre-join preview. Never read by a recorder: the call publishes a clone. */
  readonly callTrack: MediaStreamTrack;
  setBackground(url: string | null): void;
  /** The raw camera track to cut out (the engine clones it), or null for none. */
  setSource(track: MediaStreamTrack | null): void;
  /** Opens a second output for the studio recording, written every `every`-th frame (1 = all). Returns its track. */
  openRecording(every: number): MediaStreamTrack;
  /** Closes the gate of the recording output (`openRecording` leaves it closed, a second recorder on the same output needs it closed again): no frame is written until `beginRecording`. Call it before the recorder starts. */
  armRecording(): Promise<void>;
  /** The raw camera recorder was called at this instant (client clock). The studio notes which camera frame that recording began with. */
  noteCameraStart(atClientMs: number): void;
  /**
   * Lets the frames flow into the recording output. Call it right after the recorder that reads the track was started: the first frame written then is the first
   * frame of the recorder's file. Resolves with what is known of that frame (when the camera captured it, and the same for the first frame of the camera
   * recording that was called at `cameraCallMs`), or null when no frame came in time.
   */
  beginRecording(cameraCallMs: number | null): Promise<FirstFrame | null>;
  setRecordingEvery(every: number): void;
  closeRecording(): void;
  dispose(): void;
}

export type StudioEngineFactory = (events: StudioEngineEvents) => StudioEngine | null;

function streams(): InsertableStreams | null {
  const scope = globalThis as unknown as Partial<InsertableStreams>;
  if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" || typeof VideoFrame === "undefined") return null;
  if (!scope.MediaStreamTrackProcessor || !scope.MediaStreamTrackGenerator) return null;
  return scope as InsertableStreams;
}

/** True when this browser can run the studio (Chromium: insertable streams, workers, OffscreenCanvas, WebAssembly). */
export function studioSupported(): boolean {
  return streams() !== null && typeof WebAssembly === "object";
}

/** The longest (ms) a recording waits for its first studio frame before it is placed by its start event instead. */
/** How long the closed recording output is left before a recorder starts on its track, ms: far more than the frames on their way need. */
const ARM_DRAIN_MS = 250;
const FIRST_FRAME_WAIT_MS = 3000;

/** True when both tracks come from the same camera device (a track that does not name its device is never taken for the same one). */
function sameDevice(a: MediaStreamTrack, b: MediaStreamTrack): boolean {
  const id = a.getSettings().deviceId;
  return id !== undefined && id !== "" && id === b.getSettings().deviceId;
}

export class StudioPipeline implements StudioEngine {
  ready = false;
  readonly callTrack: TrackGenerator;
  private readonly api: InsertableStreams;
  private readonly worker: Worker;
  private clone: MediaStreamTrack | null = null;
  /** The camera track last handed to `setSource`: the clone stands for it, and for any later track of the same device. */
  private source: MediaStreamTrack | null = null;
  private recording: TrackGenerator | null = null;
  private disposed = false;
  /** Resolves the `beginRecording` that waits for the first frame of the recording output. */
  private firstFrame: ((first: FirstFrame | null) => void) | null = null;

  private constructor(
    api: InsertableStreams,
    private readonly events: StudioEngineEvents,
  ) {
    this.api = api;
    this.worker = new Worker(new URL("./studio-worker.ts", import.meta.url));
    this.worker.onmessage = (event: MessageEvent<ToMain>) => this.onMessage(event.data);
    this.worker.onerror = (event) => {
      event.preventDefault();
      this.fault("graphics", event.message || "worker error");
    };
    this.callTrack = new api.MediaStreamTrackGenerator({ kind: "video" });
    this.send({ type: "output", id: "call", writable: this.callTrack.writable, every: 1, gated: false }, [this.callTrack.writable]);
    this.send({ type: "init", ...MODEL_FILES });
  }

  /** Null when the browser cannot run the studio. */
  static create(events: StudioEngineEvents): StudioPipeline | null {
    const api = streams();
    return api && typeof WebAssembly === "object" ? new StudioPipeline(api, events) : null;
  }

  private send(message: ToWorker, transfer: Transferable[] = []): void {
    if (!this.disposed) this.worker.postMessage(message, transfer);
  }

  private onMessage(message: ToMain): void {
    if (this.disposed) return;
    if (message.type === "ready") {
      this.ready = true;
      this.events.onReady();
    } else if (message.type === "stats") this.events.onStats(message.stats);
    else if (message.type === "fault") this.fault(message.reason, message.detail);
    else if (message.type === "firstFrame" && message.id === "recording") {
      const waiting = this.firstFrame;
      this.firstFrame = null;
      waiting?.(message.first);
    } else if (message.type === "outputClosed" && message.id === "call") this.fault("graphics", "the output of the studio picture closed");
  }

  private fault(reason: StudioFallbackReason, detail: string): void {
    if (this.disposed) return;
    this.ready = false;
    this.events.onFault(reason, detail);
  }

  setBackground(url: string | null): void {
    this.send({ type: "background", url });
  }

  setSource(track: MediaStreamTrack | null): void {
    if (track === this.source) return;
    // A take ends by stopping the camera track the recorder held, and the room opens the camera again for the next one: a new track on the same device.
    // The clone is a track of its own and keeps delivering through that, so it is kept: the worker goes on with the same stream, the same capture clock
    // and the same smoothed mask instead of starting over. Another device, or a clone that has ended, is a new source.
    if (track && this.clone?.readyState === "live" && sameDevice(this.clone, track)) {
      this.source = track;
      return;
    }
    this.clone?.stop();
    this.clone = null;
    this.source = track;
    if (!track) {
      this.send({ type: "clearSource" });
      return;
    }
    this.clone = track.clone();
    const processor = new this.api.MediaStreamTrackProcessor({ track: this.clone, maxBufferSize: 2 });
    this.send({ type: "source", readable: processor.readable }, [processor.readable]);
  }

  openRecording(every: number): MediaStreamTrack {
    this.closeRecording();
    const generator = new this.api.MediaStreamTrackGenerator({ kind: "video" });
    this.recording = generator;
    this.send({ type: "output", id: "recording", writable: generator.writable, every, gated: true }, [generator.writable]);
    return generator;
  }

  armRecording(): Promise<void> {
    if (!this.recording) return Promise.resolve();
    this.send({ type: "gate", id: "recording", open: false });
    // The recording track outlives one recorder (a seat or studio change starts a new recorder on it). A frame written just before the gate closed may still be on
    // its way to the track's sinks, and a recorder started now could be given it as its first frame, one frame interval before the first it should have (measured:
    // the studio file began a frame earlier than the first frame reported, in about one second segment in three). Waiting lets those frames pass.
    return new Promise((resolve) => setTimeout(resolve, ARM_DRAIN_MS));
  }

  noteCameraStart(atClientMs: number): void {
    this.send({ type: "cameraStarted", atClientMs });
  }

  beginRecording(cameraCallMs: number | null): Promise<FirstFrame | null> {
    if (!this.recording || this.disposed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.firstFrame = null;
        resolve(null);
      }, FIRST_FRAME_WAIT_MS);
      this.firstFrame = (first) => {
        clearTimeout(timer);
        resolve(first);
      };
      this.send({ type: "gate", id: "recording", open: true, ...(cameraCallMs === null ? {} : { cameraCallMs }) });
    });
  }

  setRecordingEvery(every: number): void {
    this.send({ type: "rate", id: "recording", every });
  }

  closeRecording(): void {
    if (!this.recording) return;
    this.send({ type: "closeOutput", id: "recording" });
    this.recording.stop();
    this.recording = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.send({ type: "stop" });
    this.disposed = true;
    this.clone?.stop();
    this.recording?.stop();
    this.callTrack.stop();
    this.worker.terminate();
  }
}

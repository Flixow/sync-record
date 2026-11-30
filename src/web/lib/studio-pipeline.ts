// The page's side of the studio worker: hands it a clone of the camera track, a seat picture and the tracks to write the result to,
// and listens to what it reports. The camera track given to `setSource` is never read or changed here: only a clone of it is.

import type { StudioFallbackReason } from "../../shared/protocol.js";
import { MODEL_FILES } from "./studio-assets.js";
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

export class StudioPipeline implements StudioEngine {
  ready = false;
  readonly callTrack: TrackGenerator;
  private readonly api: InsertableStreams;
  private readonly worker: Worker;
  private clone: MediaStreamTrack | null = null;
  private recording: TrackGenerator | null = null;
  private disposed = false;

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
    this.send({ type: "output", id: "call", writable: this.callTrack.writable, every: 1 }, [this.callTrack.writable]);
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
    else if (message.type === "outputClosed" && message.id === "call") this.fault("graphics", "the output of the studio picture closed");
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
    this.clone?.stop();
    this.clone = null;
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
    this.send({ type: "output", id: "recording", writable: generator.writable, every }, [generator.writable]);
    return generator;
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

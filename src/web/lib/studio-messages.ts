// The messages between the page and the studio worker, and the browser interfaces the worker path needs that the DOM typings lack.

import type { StudioFallbackReason } from "../../shared/protocol.js";
import type { FirstFrame } from "./studio-anchor.js";

export type OutputId = "call" | "recording";

/** One reading of the worker over about a second. */
export interface StudioFrameStats {
  wallMs: number;
  /** Camera frames the worker processed, and frames written to the call output. */
  framesIn: number;
  framesOut: number;
  /** Frames the camera delivered that were never read (counted from gaps between timestamps). */
  gapDropped: number;
  /** Share of the window the worker spent processing (can pass 1 only by a rounding of the clock). */
  workerBusy: number;
  /** Time of the cut-out model per frame, ms (the model call and the read of its mask). */
  segMsAvg: number;
  segMsMax: number;
  /** Time of drawing the person over the seat picture and handing the frame on, ms. */
  drawMsAvg: number;
  drawMsMax: number;
  /** Of `drawMsAvg`, the part that reads the canvas into frames and hands them on, ms. */
  emitMsAvg: number;
}

export type ToWorker =
  | { type: "init"; model: string; wasmLoader: string; wasmBinary: string }
  | { type: "source"; readable: ReadableStream<VideoFrame> }
  | { type: "clearSource" }
  /** `gated`: nothing is written to this output until its gate opens. */
  | { type: "output"; id: OutputId; writable: WritableStream<VideoFrame>; every: number; gated: boolean }
  /** Closes (`open: false`) or opens a gated output; when it opens, the next frame is written and reported (`firstFrame`). `cameraCallMs`: the camera recording the segment goes beside (see `cameraStarted`). */
  | { type: "gate"; id: OutputId; open: boolean; cameraCallMs?: number }
  /** The raw camera recorder was called at this instant (client clock): the worker notes which camera frame that recording began with, so that a studio segment can be placed by it. */
  | { type: "cameraStarted"; atClientMs: number }
  | { type: "rate"; id: OutputId; every: number }
  | { type: "closeOutput"; id: OutputId }
  | { type: "background"; url: string | null }
  | { type: "stop" };

export type ToMain =
  | { type: "ready" }
  | { type: "stats"; stats: StudioFrameStats }
  | { type: "fault"; reason: StudioFallbackReason; detail: string }
  | { type: "outputClosed"; id: OutputId }
  /** The first frame written to an output after its gate opened (see `FirstFrame`). */
  | { type: "firstFrame"; id: OutputId; first: FirstFrame };

/** Insertable streams (Chromium): turns a track into a stream of frames, and a stream of frames into a track. */
export interface TrackProcessor {
  readable: ReadableStream<VideoFrame>;
}
export interface TrackGenerator extends MediaStreamTrack {
  writable: WritableStream<VideoFrame>;
}
export interface InsertableStreams {
  MediaStreamTrackProcessor: new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => TrackProcessor;
  MediaStreamTrackGenerator: new (init: { kind: "video" }) => TrackGenerator;
}

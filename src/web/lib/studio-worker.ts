// The studio worker: cuts the person out of the camera picture with a local model and draws them over the seat picture.
// Everything runs here, off the page's main thread: frames come in from a MediaStreamTrackProcessor, go out through
// MediaStreamTrackGenerators (one for the call, one for the studio recording), and the model is MediaPipe's selfie segmenter
// (WebAssembly, run on the CPU) loaded from this origin. No network call leaves the page, and nothing here can reach a recorder:
// it reads a clone of the camera track and writes tracks of its own (ADR 0001, D17).

import { FilesetResolver, ImageSegmenter } from "@mediapipe/tasks-vision";
import { clientNowMs } from "./clock.js";
import { CaptureClock } from "./studio-capture-clock.js";
import type { OutputId, StudioFrameStats, ToMain, ToWorker } from "./studio-messages.js";

/** Size of the studio picture, and of every frame this worker writes: fixed, so the encoders never see a resolution change. */
const OUT_W = 1280;
const OUT_H = 720;
/** Size the camera picture is shrunk to for the model (the landscape model takes 256 x 144). */
const SEG_W = 256;
const SEG_H = 144;
/** How much of the previous mask is kept: a little smoothing in time stops the edge from flickering. */
const MASK_KEEP = 0.35;
const STATS_EVERY_MS = 1000;

interface WorkerScope {
  postMessage(message: ToMain): void;
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
}
const scope = self as unknown as WorkerScope;

interface Output {
  writer: WritableStreamDefaultWriter<VideoFrame>;
  /** Every n-th frame is written; 1 writes them all. */
  every: number;
  count: number;
  /** A gated output writes nothing until the page opens the gate, and then reports the capture time of the first frame it wrote (see `openGate`). */
  gated: boolean;
  /** Set when the gate opened: the next frame written is reported. */
  firstFrame: boolean;
}
const outputs = new Map<OutputId, Output>();
/** Ties the timestamps of the camera frames to the client clock, so that the first frame of a recording can be told when it was captured (ADR 0001, D18, "Sync"). */
const captureClock = new CaptureClock();
/** Which camera frame the latest camera recording began with: the call that started it, the timestamp of that frame (null: not told) and the camera clock at the call. */
let cameraStart: { callMs: number; firstTimestampUs: number | null; callTimestampUs: number | null } | null = null;
/** A camera recording that was called at this instant, whose first frame is not told yet: the frames after it have not all been seen. */
let pendingCameraCallMs: number | null = null;
/** The camera recording a gate that opens now goes beside, and the frame to report with it. */
let gateCameraCallMs: number | undefined;

const outCanvas = new OffscreenCanvas(OUT_W, OUT_H);
const outCtx = outCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
const personCanvas = new OffscreenCanvas(640, 480);
const personCtx = personCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
const segCanvas = new OffscreenCanvas(SEG_W, SEG_H);
const segCtx = segCanvas.getContext("2d", { willReadFrequently: false }) as OffscreenCanvasRenderingContext2D;
const maskCanvas = new OffscreenCanvas(SEG_W, SEG_H);
const maskCtx = maskCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
const maskImage = new ImageData(SEG_W, SEG_H);
const maskAlpha = new Float32Array(SEG_W * SEG_H);

let segmenter: ImageSegmenter | null = null;
let background: ImageBitmap | null = null;
let backgroundToken = 0;
let runToken = 0;
let stopped = false;

// ---- stats ---------------------------------------------------------------------------------------------------------

let windowStart = performance.now();
let framesIn = 0;
let framesOut = 0;
let gapDropped = 0;
let busyMs = 0;
let segSum = 0;
let segMax = 0;
let drawSum = 0;
let drawMax = 0;
let emitSum = 0;
let lastFrameTs = -1;
let intervalEma = 33.3;

function report(): void {
  const now = performance.now();
  const wall = now - windowStart;
  if (wall < STATS_EVERY_MS) return;
  const stats: StudioFrameStats = {
    wallMs: wall,
    framesIn,
    framesOut,
    gapDropped,
    workerBusy: busyMs / wall,
    segMsAvg: framesIn > 0 ? segSum / framesIn : 0,
    segMsMax: segMax,
    drawMsAvg: framesIn > 0 ? drawSum / framesIn : 0,
    drawMsMax: drawMax,
    emitMsAvg: framesIn > 0 ? emitSum / framesIn : 0,
  };
  scope.postMessage({ type: "stats", stats });
  windowStart = now;
  framesIn = framesOut = gapDropped = 0;
  busyMs = segSum = segMax = drawSum = drawMax = emitSum = 0;
}

// ---- model ---------------------------------------------------------------------------------------------------------

async function loadModel(message: Extract<ToWorker, { type: "init" }>): Promise<void> {
  try {
    // The fileset is built by hand: the loader script and the binary are two files served from this origin, nothing is fetched from a CDN.
    const fileset = { wasmLoaderPath: message.wasmLoader, wasmBinaryPath: message.wasmBinary };
    void FilesetResolver; // the resolver is not used: it would look for the files by directory name
    segmenter = await ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: message.model, delegate: "CPU" },
      runningMode: "VIDEO",
      outputConfidenceMasks: true,
      outputCategoryMask: false,
    });
    scope.postMessage({ type: "ready" });
  } catch (error) {
    scope.postMessage({ type: "fault", reason: "model", detail: error instanceof Error ? error.message : String(error) });
  }
}

/** Runs the model on the shrunk picture and leaves the smoothed person mask in `maskCanvas`. Returns false when the model gave no mask. */
function segment(frame: VideoFrame, timestampMs: number): boolean {
  if (!segmenter) return false;
  segCtx.drawImage(frame, 0, 0, SEG_W, SEG_H);
  let ok = false;
  segmenter.segmentForVideo(segCanvas, timestampMs, (result) => {
    const mask = result.confidenceMasks?.[0];
    if (!mask) return;
    const probability = mask.getAsFloat32Array();
    const pixels = maskImage.data;
    const count = Math.min(probability.length, SEG_W * SEG_H);
    for (let i = 0; i < count; i += 1) {
      const p = probability[i] ?? 0;
      // Soft threshold: below 0.3 is room, above 0.7 is person; in between is the edge, left soft on purpose.
      const crisp = p <= 0.3 ? 0 : p >= 0.7 ? 1 : (p - 0.3) / 0.4;
      const smoothed = crisp * (1 - MASK_KEEP) + (maskAlpha[i] ?? 0) * MASK_KEEP;
      maskAlpha[i] = smoothed;
      pixels[i * 4 + 3] = Math.round(smoothed * 255);
    }
    ok = true;
  });
  if (ok) maskCtx.putImageData(maskImage, 0, 0);
  return ok;
}

/**
 * Draws the camera picture over the seat picture into `outCanvas`: the person where the mask says person. The person is cut out at
 * the size of the camera picture and scaled once onto the studio frame, so the work per frame is one small masking pass and two
 * blits, not three passes at 1280 x 720 (that cost about twice the model on a software-rendered GPU).
 */
function compose(frame: VideoFrame): void {
  const sw = frame.displayWidth;
  const sh = frame.displayHeight;
  if (personCanvas.width !== sw || personCanvas.height !== sh) {
    personCanvas.width = sw;
    personCanvas.height = sh;
  }
  // "cover": the camera picture fills the studio frame, cropped at the sides or at the top and bottom when its shape differs.
  const scale = Math.max(OUT_W / sw, OUT_H / sh);
  const dw = sw * scale;
  const dh = sh * scale;
  const dx = (OUT_W - dw) / 2;
  const dy = (OUT_H - dh) / 2;

  personCtx.globalCompositeOperation = "source-over";
  personCtx.clearRect(0, 0, sw, sh);
  personCtx.drawImage(frame, 0, 0, sw, sh);
  personCtx.globalCompositeOperation = "destination-in";
  personCtx.drawImage(maskCanvas, 0, 0, sw, sh); // the mask is soft at its edge by the smoothing and the bilinear scale
  personCtx.globalCompositeOperation = "source-over";

  if (background) outCtx.drawImage(background, 0, 0, OUT_W, OUT_H);
  else {
    outCtx.fillStyle = "#1c1f26";
    outCtx.fillRect(0, 0, OUT_W, OUT_H);
  }
  outCtx.drawImage(personCanvas, dx, dy, dw, dh);
}

/** Notes which camera frame the camera recording called at `callMs` began with, once the log of frames shows it (or, with `force`, as well as it can). */
function resolveCameraStart(callMs: number, force: boolean): void {
  if (!force && !captureClock.reaches(callMs)) return;
  pendingCameraCallMs = null;
  cameraStart = { callMs, firstTimestampUs: captureClock.firstFrameAtOrAfter(callMs), callTimestampUs: captureClock.timestampAt(callMs) };
}

function emit(timestamp: number): void {
  // One frame is read from the canvas once and shared: every output gets a reference to it.
  let shared: VideoFrame | null = null;
  for (const [id, output] of outputs) {
    if (output.gated) continue;
    output.count += 1;
    if (output.count % output.every !== 0) continue;
    const writer = output.writer;
    // A sink that is not keeping up must not make this worker wait: that frame is dropped, the next one goes.
    if (writer.desiredSize !== null && writer.desiredSize <= 0) continue;
    shared ??= new VideoFrame(outCanvas, { timestamp });
    const copy = shared.clone();
    writer.write(copy).catch(() => {
      copy.close();
      if (outputs.get(id)?.writer !== writer) return; // a late failure of an output that was replaced since
      outputs.delete(id);
      scope.postMessage({ type: "outputClosed", id });
    });
    if (id === "call") framesOut += 1;
    if (output.firstFrame) {
      // the first frame this recording output wrote: it becomes time 0 of the recorder's file, so the file's content starts when it was captured
      output.firstFrame = false;
      if (pendingCameraCallMs !== null) resolveCameraStart(pendingCameraCallMs, true);
      const beside = cameraStart !== null && cameraStart.callMs === gateCameraCallMs ? cameraStart : null;
      scope.postMessage({
        type: "firstFrame",
        id,
        first: { timestampUs: timestamp, cameraFirstTimestampUs: beside?.firstTimestampUs ?? null, cameraCallTimestampUs: beside?.callTimestampUs ?? null, intervalMs: captureClock.intervalMs() },
      });
    }
  }
  shared?.close();
}

function handle(frame: VideoFrame): void {
  const start = performance.now();
  const timestampMs = frame.timestamp / 1000;
  captureClock.observe(frame.timestamp, clientNowMs());
  if (pendingCameraCallMs !== null) resolveCameraStart(pendingCameraCallMs, false);
  framesIn += 1;
  if (lastFrameTs >= 0) {
    const gap = timestampMs - lastFrameTs;
    if (gap > 0 && gap < 1000) {
      intervalEma = intervalEma * 0.9 + gap * 0.1;
      const missed = Math.round(gap / Math.max(intervalEma, 8)) - 1;
      if (missed > 0 && gap > intervalEma * 1.6) gapDropped += missed;
    }
  }
  lastFrameTs = timestampMs;
  const segStart = performance.now();
  const masked = segment(frame, timestampMs);
  const segMs = performance.now() - segStart;
  segSum += segMs;
  segMax = Math.max(segMax, segMs);
  if (masked) {
    const drawStart = performance.now();
    compose(frame);
    const composed = performance.now();
    emit(frame.timestamp);
    const drawMs = performance.now() - drawStart;
    emitSum += performance.now() - composed;
    drawSum += drawMs;
    drawMax = Math.max(drawMax, drawMs);
  }
  busyMs += performance.now() - start;
  report();
}

async function run(readable: ReadableStream<VideoFrame>): Promise<void> {
  const token = ++runToken;
  const reader = readable.getReader();
  lastFrameTs = -1;
  try {
    while (token === runToken && !stopped) {
      const { value: frame, done } = await reader.read();
      if (done || !frame) break;
      try {
        if (token === runToken) handle(frame);
      } finally {
        frame.close();
      }
    }
  } catch (error) {
    if (token === runToken) scope.postMessage({ type: "fault", reason: "graphics", detail: error instanceof Error ? error.message : String(error) });
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

async function setBackground(url: string | null): Promise<void> {
  const token = ++backgroundToken;
  if (url === null) {
    background = null;
    return;
  }
  try {
    const response = await fetch(url);
    const bitmap = await createImageBitmap(await response.blob());
    if (token !== backgroundToken) {
      bitmap.close();
      return;
    }
    background?.close();
    background = bitmap;
  } catch (error) {
    scope.postMessage({ type: "fault", reason: "graphics", detail: `background: ${error instanceof Error ? error.message : String(error)}` });
  }
}

scope.onmessage = (event) => {
  const message = event.data;
  switch (message.type) {
    case "init":
      void loadModel(message);
      break;
    case "output":
      outputs.get(message.id)?.writer.releaseLock();
      outputs.set(message.id, { writer: message.writable.getWriter(), every: message.every, count: 0, gated: message.gated, firstFrame: false });
      break;
    case "gate":
      {
        const output = outputs.get(message.id);
        if (output) {
          output.gated = !message.open;
          output.firstFrame = message.open;
          output.count = output.every - 1; // when it opens, the next frame is written, not the one after it
          gateCameraCallMs = message.cameraCallMs;
        }
      }
      break;
    case "cameraStarted":
      pendingCameraCallMs = message.atClientMs;
      resolveCameraStart(message.atClientMs, false);
      break;
    case "rate":
      {
        const output = outputs.get(message.id);
        if (output) output.every = Math.max(1, message.every);
      }
      break;
    case "closeOutput":
      {
        const output = outputs.get(message.id);
        outputs.delete(message.id);
        output?.writer.close().catch(() => undefined);
      }
      break;
    case "background":
      void setBackground(message.url);
      break;
    case "source":
      captureClock.reset();
      void run(message.readable);
      break;
    case "clearSource":
      runToken += 1;
      break;
    case "stop":
      stopped = true;
      runToken += 1;
      for (const output of outputs.values()) output.writer.close().catch(() => undefined);
      outputs.clear();
      segmenter?.close();
      segmenter = null;
      background?.close();
      background = null;
      break;
  }
};

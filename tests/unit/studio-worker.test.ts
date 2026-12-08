import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToMain, ToWorker } from "../../src/web/lib/studio-messages.js";

// The studio worker must never leave the call or the preview without a picture: a frame the model gave no mask for goes out as the plain
// camera picture, and a timer repeats the latest picture while the camera is silent. The worker is run here with its browser interfaces
// replaced by recorders (canvas, frames, model) and with fake timers.

const model = vi.hoisted(() => ({ mask: true }));
vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: {},
  ImageSegmenter: {
    createFromOptions: async () => ({
      close: () => undefined,
      segmentForVideo: (_canvas: unknown, _timestampMs: number, done: (result: unknown) => void) => {
        if (!model.mask) return done({});
        done({ confidenceMasks: [{ getAsFloat32Array: () => new Float32Array(256 * 144).fill(1) }] });
      },
    }),
  },
}));

interface Draw {
  canvas: number;
  source: unknown;
  args: number[];
}
const draws: Draw[] = [];
let canvasCount = 0;

class FakeCanvas {
  readonly id = ++canvasCount; // 1: the studio frame, 2: the cut-out person, 3: the model's input, 4: the mask
  constructor(
    public width: number,
    public height: number,
  ) {}
  getContext(): unknown {
    const id = this.id;
    return {
      globalCompositeOperation: "source-over",
      fillStyle: "",
      drawImage: (source: unknown, ...args: number[]) => void draws.push({ canvas: id, source, args }),
      clearRect: () => undefined,
      fillRect: () => undefined,
      putImageData: () => undefined,
    };
  }
}

class FakeFrame {
  closed = false;
  readonly displayWidth: number;
  readonly displayHeight: number;
  constructor(
    source: { displayWidth?: number; displayHeight?: number; width?: number; height?: number },
    readonly init: { timestamp: number },
  ) {
    this.displayWidth = source.displayWidth ?? source.width ?? 0;
    this.displayHeight = source.displayHeight ?? source.height ?? 0;
  }
  get timestamp(): number {
    return this.init.timestamp;
  }
  clone(): FakeFrame {
    return new FakeFrame(this, this.init);
  }
  close(): void {
    this.closed = true;
  }
}

/** A camera frame of a 4:3 camera: the studio frame is 16:9, so the cover crop cuts its top and bottom (scale 2: 1280 x 960 at y = -120). */
const camera = (timestamp: number): FakeFrame => new FakeFrame({ displayWidth: 640, displayHeight: 480 }, { timestamp });

interface Sink {
  frames: Array<{ timestamp: number }>;
}
function sink(): { stream: WritableStream<unknown>; sink: Sink } {
  const record: Sink = { frames: [] };
  return { stream: new WritableStream({ write: (frame: { timestamp: number }) => void record.frames.push({ timestamp: frame.timestamp }) }), sink: record };
}

interface Source {
  readable: ReadableStream<unknown>;
  push: (frame: FakeFrame) => void;
  end: () => void;
}
function source(): Source {
  let controller!: ReadableStreamDefaultController<unknown>;
  const readable = new ReadableStream({ start: (c) => void (controller = c) });
  return { readable, push: (frame) => controller.enqueue(frame), end: () => controller.close() };
}

interface Harness {
  send: (message: ToWorker) => Promise<void>;
  posted: ToMain[];
  /** Adds an output and returns what it received. */
  output: (id: "call" | "recording", gated?: boolean) => Promise<Sink>;
  /** Attaches a camera and returns it. */
  attach: () => Promise<Source>;
  /** Hands the worker a frame and lets it work. */
  frame: (from: Source, timestamp: number) => Promise<void>;
  /** Lets `ms` pass on the fake clock, with the worker's timers firing. */
  wait: (ms: number) => Promise<void>;
}

async function load(): Promise<Harness> {
  const posted: ToMain[] = [];
  const scope: { postMessage: (message: ToMain) => void; onmessage: ((event: { data: ToWorker }) => void) | null } = { postMessage: (message) => void posted.push(message), onmessage: null };
  vi.stubGlobal("self", scope);
  vi.stubGlobal("OffscreenCanvas", FakeCanvas);
  vi.stubGlobal("VideoFrame", FakeFrame);
  vi.stubGlobal("ImageData", class { data = new Uint8ClampedArray(256 * 144 * 4); });
  // The worker runs its set-up when it is loaded, on the globals stubbed just above: a static import would load it before them.
  await import("../../src/web/lib/studio-worker.js");
  const send = async (message: ToWorker): Promise<void> => {
    scope.onmessage?.({ data: message });
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    send,
    posted,
    output: async (id, gated = false) => {
      const made = sink();
      await send({ type: "output", id, writable: made.stream as WritableStream<VideoFrame>, every: 1, gated });
      return made.sink;
    },
    attach: async () => {
      const made = source();
      await send({ type: "source", readable: made.readable as ReadableStream<VideoFrame> });
      return made;
    },
    frame: async (from, timestamp) => {
      from.push(camera(timestamp));
      await vi.advanceTimersByTimeAsync(0);
    },
    wait: async (ms) => void (await vi.advanceTimersByTimeAsync(ms)),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  vi.resetModules();
  draws.length = 0;
  canvasCount = 0;
  model.mask = true;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const timestamps = (record: Sink): number[] => record.frames.map((frame) => frame.timestamp);

describe("studio worker: the camera picture when there is no mask", () => {
  it("writes the plain camera picture, cover-cropped over the whole studio frame, when the model gives no mask", async () => {
    const h = await load();
    await h.send({ type: "init", model: "m", wasmLoader: "l", wasmBinary: "b" });
    model.mask = false;
    const call = await h.output("call");
    const cam = await h.attach();

    await h.frame(cam, 1_000_000);

    expect(timestamps(call)).toEqual([1_000_000]);
    const onStudioFrame = draws.filter((draw) => draw.canvas === 1);
    expect(onStudioFrame).toHaveLength(1); // no seat picture, no cut-out person: the camera and nothing else
    expect(onStudioFrame[0]!.source).toBeInstanceOf(FakeFrame);
    expect(onStudioFrame[0]!.args).toEqual([0, -120, 1280, 960]);
    expect(draws.some((draw) => draw.canvas === 2 && draw.args.length === 4 && draw.source instanceof FakeCanvas)).toBe(false); // the mask is never applied
  });

  it("keeps writing frames while the model is still loading", async () => {
    const h = await load(); // no init: there is no model yet
    const call = await h.output("call");
    const cam = await h.attach();

    await h.frame(cam, 1_000_000);
    await h.frame(cam, 1_033_333);

    expect(timestamps(call)).toEqual([1_000_000, 1_033_333]);
  });

  it("goes back to the cut-out picture as soon as the model gives a mask", async () => {
    const h = await load();
    await h.send({ type: "init", model: "m", wasmLoader: "l", wasmBinary: "b" });
    const call = await h.output("call");
    const cam = await h.attach();
    model.mask = false;
    await h.frame(cam, 1_000_000);
    draws.length = 0;
    model.mask = true;
    await h.frame(cam, 1_033_333);

    expect(timestamps(call)).toEqual([1_000_000, 1_033_333]);
    expect(draws.some((draw) => draw.canvas === 1 && draw.source instanceof FakeCanvas)).toBe(true); // the person canvas is drawn onto the studio frame
    expect(draws.some((draw) => draw.canvas === 1 && draw.source instanceof FakeFrame)).toBe(false);
  });
});

describe("studio worker: a frame without a mask of its own", () => {
  it("is drawn with the last mask once the model has produced one, and is the plain camera picture again for a new source", async () => {
    const h = await load();
    await h.send({ type: "init", model: "m", wasmLoader: "l", wasmBinary: "b" });
    const call = await h.output("call");
    const cam = await h.attach();
    await h.frame(cam, 1_000_000); // masked

    draws.length = 0;
    model.mask = false;
    await h.frame(cam, 1_033_333); // one frame the model gave no mask for
    expect(timestamps(call)).toEqual([1_000_000, 1_033_333]);
    expect(draws.some((draw) => draw.canvas === 1 && draw.source instanceof FakeCanvas)).toBe(true); // the cut-out person with the old mask, over the seat picture
    expect(draws.some((draw) => draw.canvas === 1 && draw.source instanceof FakeFrame)).toBe(false); // not the real room

    const next = await h.attach(); // a new source: the old mask is of another picture
    draws.length = 0;
    await h.frame(next, 50_000);
    expect(draws.some((draw) => draw.canvas === 1 && draw.source instanceof FakeFrame)).toBe(true);
  });
});

describe("studio worker: the watchdog", () => {
  it("repeats the latest picture to the call every 300 ms while the camera is silent, and does not fire while frames flow", async () => {
    const h = await load();
    const call = await h.output("call");
    const cam = await h.attach();

    // 30 fps for two seconds: nothing but the camera's own frames
    for (let i = 0; i < 60; i += 1) {
      await h.frame(cam, 1_000_000 + i * 33_333);
      await h.wait(33);
    }
    expect(call.frames).toHaveLength(60);

    // The last frame went out 33 ms ago. The watchdog checks every 100 ms and repeats at the first check 300 ms or more after the last write, so the first
    // repeat comes between 300 and 400 ms of silence, and the next ones 300 ms or more apart: four of them by 1300 ms.
    const last = call.frames[59]!.timestamp;
    await h.wait(266); // 299 ms of silence
    expect(call.frames).toHaveLength(60);
    await h.wait(101); // 400 ms
    expect(call.frames).toHaveLength(61);
    await h.wait(900); // 1300 ms
    expect(call.frames).toHaveLength(64);
    const repeated = timestamps(call).slice(59);
    expect(repeated[0]).toBe(last);
    expect(repeated.every((at, i) => i === 0 || at > repeated[i - 1]!)).toBe(true); // the call picture moves on in time
    expect(repeated[repeated.length - 1]! - last).toBeGreaterThanOrEqual(1_200_000);
  });

  it("writes nothing before the camera has delivered a first picture, and nothing after the source was cleared or ended", async () => {
    const h = await load();
    const call = await h.output("call");
    const cam = await h.attach();
    await h.wait(2000);
    expect(call.frames).toHaveLength(0); // no picture exists yet

    await h.frame(cam, 1_000_000);
    await h.send({ type: "clearSource" });
    await h.wait(2000);
    expect(call.frames).toHaveLength(1);

    const next = await h.attach();
    await h.frame(next, 50_000);
    next.end(); // the camera track ended
    await h.wait(2000);
    expect(call.frames).toHaveLength(2);
  });

  it("never gives the studio recording a repeated picture, and a repeat is never reported as its first frame", async () => {
    const h = await load();
    const call = await h.output("call");
    const recording = await h.output("recording", true);
    const cam = await h.attach();
    await h.frame(cam, 1_000_000);

    await h.send({ type: "gate", id: "recording", open: true });
    await h.wait(1500); // the camera is silent: the call is kept alive, the recording waits for a camera frame
    expect(call.frames.length).toBeGreaterThanOrEqual(5);
    expect(recording.frames).toHaveLength(0);
    expect(h.posted.filter((message) => message.type === "firstFrame")).toHaveLength(0);

    await h.frame(cam, 2_500_000);
    expect(timestamps(recording)).toEqual([2_500_000]);
    expect(h.posted.filter((message) => message.type === "firstFrame")).toEqual([
      { type: "firstFrame", id: "recording", first: expect.objectContaining({ timestampUs: 2_500_000 }) },
    ]);
  });

  it("keeps the timestamps of the call output rising when the camera comes back with a frame older than the last repeat, and the recording keeps the real one", async () => {
    const h = await load();
    const call = await h.output("call");
    const recording = await h.output("recording");
    const cam = await h.attach();
    await h.frame(cam, 1_000_000);
    await h.wait(900); // repeats go out at 1 300 000, 1 600 000 and 1 900 000
    const before = call.frames.length;

    await h.frame(cam, 1_700_000); // captured before the last repeat, read after it

    expect(call.frames).toHaveLength(before + 1);
    const timestampsOut = timestamps(call);
    expect(timestampsOut[timestampsOut.length - 1]).toBe(timestampsOut[timestampsOut.length - 2]! + 1);
    expect(timestamps(recording).slice(-1)).toEqual([1_700_000]);
  });

  it("starts the timestamps of a new source from its own clock", async () => {
    const h = await load();
    const call = await h.output("call");
    const first = await h.attach();
    await h.frame(first, 9_000_000);

    const second = await h.attach(); // another camera: its clock is somewhere else
    await h.frame(second, 100_000);

    expect(timestamps(call)).toEqual([9_000_000, 100_000]);
  });
});

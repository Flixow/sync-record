import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioPipeline } from "../../src/web/lib/studio-pipeline.js";
import type { ToWorker } from "../../src/web/lib/studio-messages.js";

// A take ends by stopping the camera track the recorder held, and the room opens the camera again for the next take: the studio pipeline
// must go on reading its own clone of the same camera through that, and only start a new source for another camera.

const sent: ToWorker[] = [];

class FakeWorker {
  onmessage: unknown = null;
  onerror: unknown = null;
  postMessage(message: ToWorker): void {
    sent.push(message);
  }
  terminate(): void {}
}

class FakeTrack {
  readyState: "live" | "ended" = "live";
  readonly clones: FakeTrack[] = [];
  constructor(
    readonly id: string,
    private readonly deviceId: string | null,
  ) {}
  getSettings(): { deviceId?: string } {
    return this.deviceId === null ? {} : { deviceId: this.deviceId };
  }
  clone(): FakeTrack {
    const clone = new FakeTrack(`${this.id}-clone`, this.deviceId);
    this.clones.push(clone);
    return clone;
  }
  stop(): void {
    this.readyState = "ended";
  }
}

class FakeGenerator extends FakeTrack {
  readonly writable = {};
  constructor() {
    super("generator", null);
  }
}

const track = (id: string, deviceId: string | null = "cam-device"): MediaStreamTrack => new FakeTrack(id, deviceId) as unknown as MediaStreamTrack;
const clonesOf = (original: MediaStreamTrack): FakeTrack[] => (original as unknown as FakeTrack).clones;
const sources = (): ToWorker[] => sent.filter((message) => message.type === "source");
const clears = (): ToWorker[] => sent.filter((message) => message.type === "clearSource");

function pipeline(): StudioPipeline {
  const made = StudioPipeline.create({ onReady: () => undefined, onStats: () => undefined, onFault: () => undefined });
  if (!made) throw new Error("the fake browser must be able to run the studio");
  return made;
}

beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.stubGlobal("VideoFrame", class {});
  vi.stubGlobal("MediaStreamTrackGenerator", FakeGenerator);
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = {}; });
});
afterEach(() => vi.unstubAllGlobals());

describe("StudioPipeline.setSource", () => {
  it("keeps the running source when the camera is opened again for the next take", () => {
    const engine = pipeline();
    const duringTake = track("take-1");
    engine.setSource(duringTake);
    expect(sources()).toHaveLength(1);
    const [clone] = clonesOf(duringTake);

    duringTake.stop(); // the recorder stopped the camera at the end of the take
    engine.setSource(track("preview-2")); // the same device, opened again

    expect(sources()).toHaveLength(1); // the worker was told nothing: its stream, capture clock and mask go on
    expect(clears()).toHaveLength(0);
    expect(clone!.readyState).toBe("live");

    engine.setSource(track("take-2")); // and again when the next take starts
    expect(sources()).toHaveLength(1);
  });

  it("does nothing when it is handed the track it already reads", () => {
    const engine = pipeline();
    const camera = track("cam");
    engine.setSource(camera);
    engine.setSource(camera);
    expect(sources()).toHaveLength(1);
    expect(clonesOf(camera)).toHaveLength(1);
  });

  it("switches the source for another camera, and stops the clone of the old one", () => {
    const engine = pipeline();
    const first = track("cam-a", "device-a");
    engine.setSource(first);
    engine.setSource(track("cam-b", "device-b"));

    expect(sources()).toHaveLength(2);
    expect(clonesOf(first)[0]!.readyState).toBe("ended");
  });

  it("starts a new source when the clone has ended (the camera was unplugged and plugged again), and when a track does not say which device it is", () => {
    const engine = pipeline();
    const first = track("cam-1");
    engine.setSource(first);
    clonesOf(first)[0]!.stop(); // the device went away: the clone ended by itself
    engine.setSource(track("cam-2"));
    expect(sources()).toHaveLength(2);

    const unnamed = track("cam-3", null);
    engine.setSource(unnamed);
    engine.setSource(track("cam-4", null));
    expect(sources()).toHaveLength(4);
  });

  it("clears the source when told there is none, and reads the next camera afresh", () => {
    const engine = pipeline();
    const camera = track("cam");
    engine.setSource(camera);
    engine.setSource(null);
    expect(clears()).toHaveLength(1);
    expect(clonesOf(camera)[0]!.readyState).toBe("ended");

    engine.setSource(track("cam-again"));
    expect(sources()).toHaveLength(2);
  });
});

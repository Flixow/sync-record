import { describe, expect, it } from "vitest";
import { StudioController, type StudioInput } from "../../src/web/lib/studio-controller.js";
import type { StudioEngine, StudioEngineEvents } from "../../src/web/lib/studio-pipeline.js";

// The controller keeps its fallback state while the camera is gone for a moment (a take ended and the devices reopen), and the call
// picture key changes with every new pipeline so that the call republishes.

function fakeTrack(id: string): MediaStreamTrack {
  const track: Partial<MediaStreamTrack> = { id, readyState: "live", stop: () => undefined, clone: () => fakeTrack(`${id}-clone`) };
  return track as MediaStreamTrack;
}

interface Made {
  events: StudioEngineEvents;
  sources: Array<string | null>;
}

function setup(): { controller: StudioController; made: Made[] } {
  const made: Made[] = [];
  const controller = new StudioController({
    factory: (events) => {
      const record: Made = { events, sources: [] };
      made.push(record);
      const callTrack = fakeTrack(`call-${made.length}`);
      const engine: StudioEngine = {
        ready: true,
        callTrack,
        setBackground: () => undefined,
        setSource: (track) => void record.sources.push(track ? track.id : null),
        openRecording: () => fakeTrack("rec"),
        setRecordingEvery: () => undefined,
        armRecording: () => Promise.resolve(),
        noteCameraStart: () => undefined,
        beginRecording: () => Promise.resolve(null),
        closeRecording: () => undefined,
        dispose: () => undefined,
      };
      return engine;
    },
    now: () => 0,
    onChange: () => undefined,
  });
  return { controller, made };
}

const on = (camera: MediaStreamTrack | null): StudioInput => ({ studio: "loft", seat: 1, camera, recording: false });

describe("StudioController", () => {
  it("keeps the fallback level when the camera is gone for a moment, and drops it when the studio is switched off", () => {
    const { controller, made } = setup();
    const camera = fakeTrack("cam");
    controller.update(on(camera));
    made[0]!.events.onFault("model", "x");
    expect(controller.fallback?.level).toBe("call-off");

    controller.update(on(null)); // between takes
    expect(controller.fallback?.level).toBe("call-off");
    controller.update(on(camera));
    expect(controller.fallback?.level).toBe("call-off");
    expect(made).toHaveLength(1);

    controller.update({ studio: null, seat: 1, camera, recording: false });
    expect(controller.fallback).toBeNull();
  });

  it("keeps the pipeline, the model and the source when the camera comes back, and hands it the new camera", () => {
    const { controller, made } = setup();
    controller.update(on(fakeTrack("cam-1")));
    const key = controller.callWish()?.key;
    controller.update(on(null));
    controller.update(on(fakeTrack("cam-2")));
    expect(made).toHaveLength(1);
    expect(made[0]!.sources).toEqual(["cam-1", "cam-2"]); // the source is not cleared in the gap: the pipeline decides whether the new camera is the same one
    expect(controller.callWish()?.key).toBe(key);
  });

  it("names every new pipeline differently, so the call republishes after a retry", () => {
    const { controller, made } = setup();
    const camera = fakeTrack("cam");
    controller.update(on(camera));
    const first = controller.callWish()?.key;
    made[0]!.events.onFault("graphics", "x");
    controller.retry();
    controller.update(on(camera));
    expect(made).toHaveLength(2);
    expect(controller.callWish()?.key).not.toBe(first);
  });
});

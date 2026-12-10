// S-1218: the camera and the microphone are let go when the conversation is left and when the room closes, and a device that is
// replaced or that opens too late does not stay open. A device is "held" while any track the page made of it is live: the capture,
// the call's clones of it, the studio pipeline's clone.
import { afterEach, describe, expect, it } from "vitest";
import type { StudioEngine, StudioEngineEvents } from "../../src/web/lib/studio-pipeline.js";
import type { Harness } from "./room-harness.js";
import { FakeTrack, createHarness, idleTake, recordingTake, settle, until } from "./room-harness.js";

let h: Harness | null = null;
afterEach(() => {
  h?.room.dispose();
  h = null;
});

/** Every track the page opened, with all clones made of them, at any depth. */
function everyTrack(harness: Harness): FakeTrack[] {
  const out: FakeTrack[] = [];
  const walk = (track: FakeTrack): void => {
    out.push(track);
    track.clones.forEach(walk);
  };
  for (const stream of [...harness.mics, ...harness.processedMics, ...harness.cameraStreams, ...harness.screens]) stream.getTracks().forEach(walk);
  return out;
}
const live = (harness: Harness): FakeTrack[] => everyTrack(harness).filter((track) => track.readyState === "live");

async function inCall(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  h = createHarness({ callEnabled: true, ...options });
  await h.room.init();
  h.room.setHeadphones("no"); // a separate processed capture too: the most media a call opens
  await h.room.joinConversation();
  await settle();
  return h;
}

/** A studio pipeline that, like the real one, keeps a clone of the camera it was given until it is disposed. */
function cloningStudio(): (events: StudioEngineEvents) => StudioEngine {
  return () => {
    let clone: FakeTrack | null = null;
    return {
      ready: true,
      callTrack: new FakeTrack("video") as unknown as MediaStreamTrack,
      setBackground: () => undefined,
      setSource: (track) => {
        clone = track ? (track as unknown as FakeTrack).clone() : null;
      },
      openRecording: () => new FakeTrack("video") as unknown as MediaStreamTrack,
      setRecordingEvery: () => undefined,
      armRecording: () => Promise.resolve(),
      noteCameraStart: () => undefined,
      beginRecording: () => Promise.resolve(null),
      closeRecording: () => undefined,
      dispose: () => clone?.stop(),
    };
  };
}

describe("leaving the conversation", () => {
  it("ends every local track: the capture, the call's clones and the processed copy of the microphone", async () => {
    const harness = await inCall();
    expect(harness.livekit.publications.length).toBeGreaterThan(0);
    expect(live(harness).length).toBeGreaterThan(2);

    await harness.room.leaveCall();
    await settle();

    expect(live(harness)).toEqual([]);
    expect(harness.room.call?.state).toBe("off");
    expect(harness.room.previewCamera).toBeNull();
  });

  it("ends the pipeline's clone of the camera too", async () => {
    const harness = await inCall({ createStudio: cloningStudio(), settings: { studio: "loft" } });
    expect(everyTrack(harness).some((track) => track.readyState === "live" && harness.cameraStreams.every((stream) => !stream.getTracks().includes(track)))).toBe(true);
    await harness.room.leaveCall();
    expect(live(harness)).toEqual([]);
  });

  it("ends a screen share that nothing records", async () => {
    const harness = await inCall();
    await harness.room.shareScreen();
    expect(harness.screens).toHaveLength(1);
    await harness.room.leaveCall();
    expect(live(harness)).toEqual([]);
  });

  it("joining again opens the devices again", async () => {
    const harness = await inCall();
    await harness.room.leaveCall();
    expect(harness.room.permission).toBe("unknown");
    await harness.room.joinConversation();
    await settle();
    expect(harness.room.call?.connected).toBe(true);
    expect(live(harness).length).toBeGreaterThan(0);
    await harness.room.leaveCall();
    expect(live(harness)).toEqual([]);
  });

  it("a participant who left the conversation before the take is recorded when the take starts", async () => {
    const harness = await inCall();
    await harness.room.leaveCall();
    expect(live(harness)).toEqual([]);

    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording" && harness.recorders.length > 0, "recording");
    expect(harness.room.recordingKinds).toContain("audio");
    expect(harness.room.call?.connected).toBe(false); // the conversation stays left
  });

  it("while a take records, the recorders keep their devices; when the take ends nothing is opened again", async () => {
    const harness = await inCall();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording" && harness.recorders.length > 0, "recording");
    const recorded = harness.recorders.flatMap((recorder) => recorder.stream.getTracks() as unknown as FakeTrack[]);

    await harness.room.leaveCall();
    await settle();
    expect(recorded.every((track) => track.readyState === "live")).toBe(true); // the local recording is not touched
    expect(harness.room.recordingKinds.length).toBeGreaterThan(0);

    const opened = { ...harness.opened };
    harness.events.emit({ type: "take", take: idleTake(1) });
    await until(() => harness.room.phase !== "recording", "the take ended");
    await settle();
    expect(harness.opened).toEqual(opened); // no preview for a next take: the person left the conversation
    expect(live(harness)).toEqual([]);
  });
});

describe("closing the room", () => {
  it("ends every local track, also while a take records (the recorders finish first)", async () => {
    const harness = await inCall();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording" && harness.recorders.length > 0, "recording");
    harness.room.dispose();
    await settle();
    expect(harness.recorders.every((recorder) => !recorder.active && recorder.endReason === "stopped")).toBe(true);
    expect(live(harness)).toEqual([]);
  });

  it("the page being hidden (tab closed) ends every local track", async () => {
    const harness = await inCall({ createStudio: cloningStudio(), settings: { studio: "loft" } });
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(live(harness)).toEqual([]);
  });

  it("a device that finishes opening after the room closed is closed again", async () => {
    h = createHarness({ callEnabled: true });
    let release: () => void = () => undefined;
    h.hooks.afterMicOpen = () => new Promise<void>((resolve) => (release = resolve));
    const init = h.room.init();
    await until(() => h!.mics.length === 1, "the microphone is opening");
    h.room.dispose();
    release();
    await init;
    await settle();
    expect(live(h)).toEqual([]);
  });
});

describe("switching and retrying devices", () => {
  it("the microphone that is replaced ends", async () => {
    const harness = await inCall();
    harness.plugged.push("mic2");
    const before = harness.mics.flatMap((stream) => stream.getTracks());
    await harness.room.selectMic("mic2");
    await settle();
    const first = before[0]!;
    expect(first.readyState).toBe("ended");
    expect(harness.mics.at(-1)!.getTracks()[0]!.readyState).toBe("live");
  });

  it("two opens in flight leave one live microphone", async () => {
    h = createHarness({ callEnabled: true });
    await h.room.init();
    h.plugged.push("mic2", "mic3");
    const gates: (() => void)[] = [];
    h.hooks.afterMicOpen = () => new Promise<void>((resolve) => gates.push(resolve));
    const a = h.room.selectMic("mic2");
    const b = h.room.selectMic("mic3");
    await until(() => gates.length === 2, "both opens started");
    gates[1]!();
    await b;
    gates[0]!();
    await a;
    await settle();
    const liveMics = h.mics.filter((stream) => stream.getTracks().some((track) => track.readyState === "live"));
    expect(liveMics).toHaveLength(1);
  });

  it("a camera that is switched off ends", async () => {
    const harness = await inCall();
    await harness.room.setWantCamera(false);
    expect(harness.cameraStreams.flatMap((stream) => stream.getTracks()).every((track) => track.readyState === "ended")).toBe(true);
  });
});

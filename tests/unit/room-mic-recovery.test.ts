import { afterEach, describe, expect, it } from "vitest";
import type { RosterEntry } from "../../src/shared/protocol.js";
import { MAX_ATTEMPTS } from "../../src/web/lib/mic-recovery.js";
import { MIC_ALERT_GRACE_MS } from "../../src/web/lib/mic-watch.js";
import { createHarness, endTracks, FakeRecorder, idleTake, recordingTake, settle, until, type Harness } from "./room-harness.js";

let h: Harness | null = null;
afterEach(() => {
  h?.room.dispose();
  h = null;
});

const failure = (name: string): Error => Object.assign(new Error(name), { name });

async function recordingRoom(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  h = createHarness(options);
  await h.room.init();
  h.events.emit({ type: "take", take: recordingTake(1) });
  await until(() => h!.room.phase === "recording", "recording");
  return h;
}

const audio = (harness: Harness): FakeRecorder[] => harness.recorders.filter((recorder) => recorder.kind === "audio");
const activeAudio = (harness: Harness): FakeRecorder[] => audio(harness).filter((recorder) => recorder.active);
/** The steps of keeping the microphone recorded; the other evidence (permission, device changes, track events) is checked separately. */
const recoverySteps = (harness: Harness) => harness.collector.captureEvents.filter((event) => event.event === "lost" || event.event === "reacquire");
const reacquires = (harness: Harness) => harness.collector.captureEvents.filter((event) => event.event === "reacquire");

describe("the microphone track ends in the middle of a take", () => {
  it("opens the same microphone again and records it as the next segment while the camera keeps recording", async () => {
    const harness = await recordingRoom();
    const first = audio(harness)[0]!;
    const camera = harness.recorders.find((recorder) => recorder.kind === "camera")!;
    endTracks(first);
    await until(() => activeAudio(harness).length === 1, "second audio recorder");
    await settle();

    expect(first.endReason).toBe("trackEnded");
    expect(camera.active).toBe(true);
    expect(audio(harness)).toHaveLength(2);
    expect(audio(harness)[1]?.init.startedBy).toBe("recovery");
    expect(audio(harness)[1]?.init.settings).toBeDefined();
    expect(harness.room.micLoss).toBeNull();
    expect(harness.room.phase).toBe("recording");
    // the evidence around it: the permission, the start decision of the take, how the track ended, and the take each segment belongs to
    const kinds = harness.collector.captureEvents.map((event) => event.event);
    expect(kinds).toEqual(expect.arrayContaining(["permission", "autoStart", "trackEnded"]));
    expect(harness.collector.captureEvents.find((event) => event.event === "autoStart")).toMatchObject({ decision: "start", missing: [] });
    expect([...harness.collector.tracks.values()].filter((track) => track.kind === "audio").map((track) => track.take)).toEqual([1, 1]);
    expect(recoverySteps(harness).map((event) => [event.event, event.trigger, event.attempt, event.device, event.result])).toEqual([
      ["lost", "trackEnded", undefined, undefined, undefined],
      ["reacquire", "trackEnded", 1, "same", "ok"],
    ]);
    // both segments belong to the one take and are uploaded like any recording
    expect(harness.room.recordings).toHaveLength(3);
  });

  it("tells the host while it is gone, and stops telling once it records again", async () => {
    const harness = await recordingRoom({ guest: false });
    const sleeping = harness.micScript;
    sleeping.push(failure("NotReadableError"), failure("NotReadableError"), failure("NotReadableError"));
    endTracks(audio(harness)[0]!);
    await until(() => harness.room.micLoss?.state === "failed", "failed state");
    expect(harness.collector.lastMicState).toBe("failed");

    // what the host's page does with the roster the collector sends
    const guest: RosterEntry = { participantId: "p2-guest", name: "Guest", host: false, online: true, status: "active", state: "recording", kinds: ["camera"], micState: "failed" };
    harness.events.emit({ type: "roster", roster: [guest] });
    expect(harness.room.micAlerts).toMatchObject([{ participantId: "p2-guest", name: "Guest", reason: "failed" }]);
    harness.events.emit({ type: "roster", roster: [{ ...guest, kinds: ["audio", "camera"], micState: undefined }] });
    expect(harness.room.micAlerts).toEqual([]);
  });

  it("retries a bounded number of times, then says so and lets the participant pick a microphone, which records as the next segment", async () => {
    const harness = await recordingRoom();
    harness.micScript.push(...Array.from({ length: MAX_ATTEMPTS }, () => failure("NotReadableError")));
    endTracks(audio(harness)[0]!);
    await until(() => harness.room.micLoss?.state === "failed", "failed state");
    await settle();

    expect(activeAudio(harness)).toHaveLength(0);
    expect(harness.recorders.find((recorder) => recorder.kind === "camera")?.active).toBe(true); // the take goes on
    expect(harness.room.phase).toBe("recording"); // the run stays open: the participant can still rejoin the take
    expect(harness.sleeps).toEqual([500, 2000, 5000]);
    expect(reacquires(harness).map((event) => [event.attempt, event.result, event.error])).toEqual([
      [1, "failed", "NotReadableError"],
      [2, "failed", "NotReadableError"],
      [3, "gaveUp", "NotReadableError"],
    ]);
    expect(harness.collector.lastMicState).toBe("failed");

    harness.plugged.push("headset");
    await harness.room.chooseMic("headset");
    expect(activeAudio(harness)).toHaveLength(1);
    expect(activeAudio(harness)[0]?.init.startedBy).toBe("manual");
    expect(harness.room.micLoss).toBeNull();
    await until(() => harness.collector.lastMicState === null, "micState cleared");
    expect(recoverySteps(harness).at(-1)).toMatchObject({ event: "reacquire", trigger: "manual", device: "chosen", result: "ok" });
  });

  it("falls back to the default microphone when the device is gone", async () => {
    const harness = await recordingRoom();
    harness.plugged.splice(0, 1, "built-in");
    endTracks(audio(harness)[0]!);
    await until(() => activeAudio(harness).length === 1, "second audio recorder");
    expect(reacquires(harness)[0]).toMatchObject({ attempt: 1, device: "default", result: "ok" });
    expect(activeAudio(harness)[0]?.init.stream.getAudioTracks()[0]?.getSettings().deviceId).toBe("built-in");
  });

  it("tries again when a device is plugged in after the retries were used up", async () => {
    const harness = await recordingRoom();
    harness.plugged.splice(0, 1); // nothing plugged in
    harness.micScript.push(...Array.from({ length: MAX_ATTEMPTS }, () => failure("NotFoundError")));
    endTracks(audio(harness)[0]!);
    await until(() => harness.room.micLoss?.state === "failed", "failed state");
    harness.plugged.push("usb");
    harness.deviceChange();
    await until(() => activeAudio(harness).length === 1, "recorded again");
    expect(harness.room.micLoss).toBeNull();
    expect(harness.collector.captureEvents.find((event) => event.event === "lost" && event.trigger === "deviceChange")).toBeDefined();
  });

  it("records a new segment each time it ends, and gives up on a device that keeps failing within seconds", async () => {
    const harness = await recordingRoom();
    for (let round = 1; round <= MAX_ATTEMPTS; round += 1) {
      endTracks(activeAudio(harness)[0]!);
      await until(() => activeAudio(harness).length === 1 && audio(harness).length === round + 1, `segment ${round + 1}`);
    }
    expect(audio(harness)).toHaveLength(MAX_ATTEMPTS + 1);
    // the attempts of this run are spent: the next loss is not retried again
    endTracks(activeAudio(harness)[0]!);
    await until(() => harness.room.micLoss?.state === "failed", "failed state");
    await settle();
    expect(audio(harness)).toHaveLength(MAX_ATTEMPTS + 1);
    expect(reacquires(harness).at(-1)).toMatchObject({ result: "gaveUp", attempt: MAX_ATTEMPTS });
  });

  it("a segment that recorded for a while earns a fresh set of attempts", async () => {
    const harness = await recordingRoom();
    for (let round = 1; round <= MAX_ATTEMPTS + 1; round += 1) {
      harness.clock.nowMs += 60_000;
      endTracks(activeAudio(harness)[0]!);
      await until(() => activeAudio(harness).length === 1 && audio(harness).length === round + 1, `segment ${round + 1}`);
    }
    expect(harness.room.micLoss).toBeNull();
  });

  it("does not bring the microphone back once the take is over", async () => {
    const harness = await recordingRoom();
    harness.micScript.push(failure("NotReadableError"));
    endTracks(audio(harness)[0]!);
    harness.events.emit({ type: "take", take: idleTake(1) });
    await settle(60);
    expect(activeAudio(harness)).toHaveLength(0);
    expect(harness.room.micLoss).toBeNull();
    expect(harness.room.phase).toBe("setup");
  });

  it("keeps a participant who records the microphone only in the take: no camera, no recorder left, the run stays open until it is back", async () => {
    const harness = await recordingRoom({ cameras: 0 });
    endTracks(audio(harness)[0]!);
    await until(() => activeAudio(harness).length === 1, "second audio recorder");
    expect(harness.room.phase).toBe("recording");
    expect(harness.room.micLoss).toBeNull();
  });

  it("lets a participant without a camera press Start after the retries were used up: the Start button records again and the room keeps answering", async () => {
    const harness = await recordingRoom({ cameras: 0 });
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) harness.micScript.push(failure("NotReadableError"));
    endTracks(audio(harness)[0]!);
    await until(() => harness.room.micLoss?.state === "failed", "failed state");
    expect(harness.room.phase).toBe("recording"); // the run stays open: the take banner and its button are still there
    await harness.room.start();
    expect(activeAudio(harness)).toHaveLength(1);
    expect(harness.room.micLoss).toBeNull();
    // the queue is not stuck behind the start: the take ends and the recorder with it
    harness.events.emit({ type: "take", take: idleTake(1) });
    await until(() => harness.room.phase === "setup" && activeAudio(harness).length === 0, "take over");
  });

  it("does not report a microphone as recorded again when the take ended while the attempt opened it", async () => {
    const harness = await recordingRoom();
    harness.hooks.afterMicOpen = async () => {
      harness.events.emit({ type: "take", take: idleTake(1) }); // the take is stopped while the device opens
      await settle(5);
    };
    endTracks(audio(harness)[0]!);
    await settle(60);
    expect(activeAudio(harness)).toHaveLength(0);
    expect(reacquires(harness).filter((event) => event.result === "ok")).toHaveLength(0);
    expect(harness.room.micLoss).toBeNull();
  });
});

describe("a take whose microphone recording fails to start", () => {
  it("is retried and records, with the camera, instead of staying silent for the rest of the take", async () => {
    h = createHarness();
    await h.room.init();
    let failed = false;
    const original = h.recorders;
    h.setEnv({
      startRecorder: async (init) => {
        if (init.kind === "audio" && !failed) {
          failed = true;
          throw new Error("encoder not ready");
        }
        const recorder = new FakeRecorder(init, 2048);
        original.push(recorder);
        return recorder;
      },
    });
    h.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => h!.room.phase === "recording", "recording after the retry");
    expect(audio(h)).toHaveLength(1);
    expect(audio(h)[0]?.init.startedBy).toBe("recovery");
    expect(h.recorders.some((recorder) => recorder.kind === "camera" && recorder.active)).toBe(true);
    expect(h.collector.captureEvents.filter((event) => event.event === "lost" || event.event === "reacquire").map((event) => [event.event, event.trigger])).toEqual([
      ["lost", "startFailed"],
      ["reacquire", "startFailed"],
    ]);
  });
});

describe("who is told, and when, in a take that runs", () => {
  it("a participant who never starts recording audio is named for the host after the grace period", async () => {
    h = createHarness();
    await h.room.init();
    h.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => h!.room.phase === "recording", "recording");
    const late: RosterEntry = { participantId: "p3-late", name: "Late", host: false, online: true, status: "active", state: "ready", kinds: [] };
    h.events.emit({ type: "roster", roster: [late] });
    expect(h.room.micAlerts).toEqual([]);
    h.clock.nowMs += MIC_ALERT_GRACE_MS;
    expect(h.room.micAlerts).toMatchObject([{ participantId: "p3-late", name: "Late", reason: "ready" }]);
  });
});

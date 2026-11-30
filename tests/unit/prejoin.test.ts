import { describe, expect, it } from "vitest";
import { Prejoin, handOffChoice, takeHandedOffChoice } from "../../src/web/lib/prejoin.js";
import type { RoomEnv } from "../../src/web/lib/room-env.js";
import { FakeStream, FakeTrack, settle } from "./room-harness.js";

interface Opened {
  mic: FakeStream[];
  processed: FakeStream[];
  camera: FakeStream[];
}

function fakeEnv(options: { recordingMissing?: string[]; callMissing?: string[]; micError?: string; outputs?: string[] } = {}): { env: RoomEnv; opened: Opened; levels: { stops: number } } {
  const opened: Opened = { mic: [], processed: [], camera: [] };
  const levels = { stops: 0 };
  const open = (list: FakeStream[], kind: "audio" | "video", deviceId: string) => async (): Promise<MediaStream> => {
    if (options.micError && kind === "audio") throw Object.assign(new Error("no"), { name: options.micError });
    const stream = new FakeStream([new FakeTrack(kind, { deviceId })]);
    list.push(stream);
    return stream as unknown as MediaStream;
  };
  const env = {
    recordingMissing: () => options.recordingMissing ?? [],
    callMissing: () => options.callMissing ?? [],
    listDevices: async () => ({
      mics: [{ deviceId: "mic1", kind: "audioinput", label: "Built-in mic" } as MediaDeviceInfo],
      cameras: [{ deviceId: "cam0", kind: "videoinput", label: "Camera" } as MediaDeviceInfo],
      outputs: (options.outputs ?? ["Built-in speakers"]).map((label, index) => ({ deviceId: `out${index}`, kind: "audiooutput", label }) as MediaDeviceInfo),
    }),
    onDeviceChange: () => () => undefined,
    openMic: open(opened.mic, "audio", "mic1"),
    openProcessedMic: open(opened.processed, "audio", "mic1"),
    openCamera: open(opened.camera, "video", "cam0"),
    watchLevel: () => () => {
      levels.stops += 1;
    },
  } as unknown as RoomEnv;
  return { env, opened, levels };
}

describe("the pre-join check", () => {
  it("asks for the microphone and camera on landing and lets the person join once the microphone is open", async () => {
    const { env, opened } = fakeEnv();
    const prejoin = new Prejoin(env);
    expect(prejoin.canJoin).toBe(false);
    await prejoin.init();
    expect(prejoin.permission).toBe("granted");
    expect(prejoin.canJoin).toBe(true);
    expect(opened.mic).toHaveLength(1);
    expect(opened.camera).toHaveLength(1);
    expect(prejoin.previewCamera).not.toBeNull();
    expect(prejoin.micId).toBe("mic1");
    prejoin.dispose();
  });

  it("cannot join without the microphone: a refusal is shown, not hidden", async () => {
    const { env } = fakeEnv({ micError: "NotAllowedError" });
    const prejoin = new Prejoin(env);
    await prejoin.init();
    expect(prejoin.permission).toBe("denied");
    expect(prejoin.canJoin).toBe(false);
    prejoin.dispose();
  });

  it("opens the processed microphone on a device that is not recorded, as the room does", async () => {
    const { env, opened } = fakeEnv({ recordingMissing: ["OPFS"] });
    const prejoin = new Prejoin(env);
    await prejoin.init();
    expect(opened.mic).toHaveLength(0);
    expect(opened.processed).toHaveLength(1);
    prejoin.dispose();
  });

  it("lets a browser without any media devices through: the room says why it cannot be used", async () => {
    const { env, opened } = fakeEnv({ recordingMissing: ["OPFS"], callMissing: ["WebRTC"] });
    const prejoin = new Prejoin(env);
    await prejoin.init();
    expect(prejoin.canJoin).toBe(true);
    expect(opened.mic.length + opened.processed.length + opened.camera.length).toBe(0);
  });

  it("pre-sets the headphones toggle from a device name, and the person's own answer wins", async () => {
    const { env } = fakeEnv({ outputs: ["AirPods Pro"] });
    const prejoin = new Prejoin(env);
    await prejoin.init();
    expect(prejoin.headphones).toBe("yes");
    expect(prejoin.headphonesAuto).toBe(true);
    prejoin.setHeadphones("no");
    await prejoin.requestPermissions(); // the devices are listed again
    expect(prejoin.headphones).toBe("no");
    prejoin.dispose();
  });

  it("switching the camera off releases the picture; switching it on opens it again", async () => {
    const { env, opened } = fakeEnv();
    const prejoin = new Prejoin(env);
    await prejoin.init();
    await prejoin.setWantCamera(false);
    expect(prejoin.previewCamera).toBeNull();
    expect(opened.camera[0]?.getTracks()[0]?.readyState).toBe("ended");
    await prejoin.setWantCamera(true);
    expect(prejoin.previewCamera).not.toBeNull();
    expect(opened.camera).toHaveLength(2);
    prejoin.dispose();
  });

  it("hands its choice to the room and lets go of every device", async () => {
    const { env, opened, levels } = fakeEnv();
    const prejoin = new Prejoin(env);
    await prejoin.init();
    await prejoin.setWantCamera(false);
    prejoin.setHeadphones("yes");
    const choice = prejoin.takeChoice();
    expect(choice).toEqual({ micId: "mic1", camId: "cam0", wantCamera: false, headphones: "yes" });
    expect(opened.mic.every((stream) => stream.getTracks().every((track) => track.readyState === "ended"))).toBe(true);
    expect(levels.stops).toBeGreaterThan(0);
    await settle(2);

    handOffChoice("sess-1", choice);
    expect(takeHandedOffChoice("sess-1")).toEqual(choice);
    expect(takeHandedOffChoice("sess-1")).toBeNull(); // once: a reload starts without it
    expect(takeHandedOffChoice("other")).toBeNull();
  });
});

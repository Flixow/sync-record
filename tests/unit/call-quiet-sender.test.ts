import { afterEach, describe, expect, it, vi } from "vitest";
import { planMic } from "../../src/web/lib/call-capture.js";
import { openMic, openProcessedMic } from "../../src/web/lib/devices.js";
import { boostsDb } from "../../src/shared/mic-balance.js";

// AU1 (S-0866): why a guest is quieter than the host in the conversation. No session was reachable, so the diagnosis is pinned
// here from the code: these tests state the facts the diagnosis rests on. If one of them changes, the diagnosis has to be redone.

describe("what the conversation sends for a guest who confirmed headphones", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubGetUserMedia() {
    const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => ({}) as MediaStream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    return getUserMedia;
  }

  it("is a clone of the raw recorded microphone: headphones route the call to the recorded track", () => {
    expect(planMic({ mode: "recorded", headphones: "yes", recordedProcessed: false })).toEqual({ route: "raw-clone", joinMuted: false, notice: null });
  });

  it("which the browser captures with auto gain, noise suppression and echo cancellation off, so nothing lifts a microphone with a low output", async () => {
    const getUserMedia = stubGetUserMedia();
    await openMic("device-1");
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { deviceId: { exact: "device-1" }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
  });

  it("while a guest without headphones is sent through the browser's auto gain, which is why only the headphone route has the problem", async () => {
    const getUserMedia = stubGetUserMedia();
    await openProcessedMic();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    expect(planMic({ mode: "recorded", headphones: "skipped", recordedProcessed: false }).route).toBe("processed");
  });
});

describe("what the editor does with a quiet microphone", () => {
  const FRAMES = 50 * 60;
  const track = (speech: [number, number][], loud: number, floor: number): Int8Array => {
    const levels = new Int8Array(FRAMES).fill(floor);
    for (const [from, to] of speech) levels.fill(loud, from * 50, to * 50);
    return levels;
  };

  it("lifts a microphone that peaks 36 dB under the host's (the gap of a real project) by 36 dB, so the preview and the export are not where it is quiet", () => {
    const host = track([[2, 8], [14, 20]], -3, -60);
    const guest = track([[8, 14], [20, 26]], -39, -80);
    expect(boostsDb([host, guest])).toEqual([0, 36]);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { ScreenCapture } from "../../src/web/lib/screen-capture.js";
import { FakeStream, FakeTrack } from "./room-harness.js";

afterEach(() => vi.unstubAllGlobals());

function setup(open: () => Promise<MediaStream>) {
  vi.stubGlobal("MediaStream", FakeStream);
  const log = { changes: 0, endedByBrowser: 0 };
  const capture = new ScreenCapture({ open, onChange: () => (log.changes += 1), onEndedByBrowser: () => (log.endedByBrowser += 1) });
  return { capture, log };
}
const share = (): { stream: FakeStream; track: FakeTrack } => {
  const track = new FakeTrack("video");
  return { stream: new FakeStream([track]), track };
};

describe("ScreenCapture", () => {
  it("keeps one stable key for the life of a share and a new one for the next share", async () => {
    const first = share();
    const second = share();
    const queue = [first, second];
    const { capture } = setup(async () => queue.shift()!.stream as unknown as MediaStream);
    expect(capture.key).toBeNull();
    await capture.start();
    const key = capture.key;
    expect(key).not.toBeNull();
    expect(capture.track).toBe(first.track);
    expect(capture.key).toBe(key);
    capture.stop();
    expect(capture.key).toBeNull();
    await capture.start();
    expect(capture.key).not.toBe(key);
  });

  it("hands recorders clones, so a recorder stopping its stream leaves the share alive", async () => {
    const { stream, track } = share();
    const { capture } = setup(async () => stream as unknown as MediaStream);
    await capture.start();
    const recording = capture.recordingStream() as unknown as FakeStream;
    const clone = recording.getVideoTracks()[0];
    expect(clone).toBeDefined();
    expect(clone).not.toBe(track);
    recording.getTracks().forEach((item) => item.stop());
    expect(track.readyState).toBe("live");
    expect(capture.track).toBe(track);
  });

  it("the browser's Stop sharing clears the share and reports it once; a manual stop does not report", async () => {
    const { stream, track } = share();
    const { capture, log } = setup(async () => stream as unknown as MediaStream);
    await capture.start();
    track.end();
    expect(capture.sharing).toBe(false);
    expect(log.endedByBrowser).toBe(1);
    expect(capture.recordingStream()).toBeNull();

    const next = share();
    const again = setup(async () => next.stream as unknown as MediaStream);
    await again.capture.start();
    again.capture.stop();
    expect(again.log.endedByBrowser).toBe(0);
    expect(next.track.readyState).toBe("ended");
  });

  it("a cancelled picker is reported as denied and leaves no share; a second start while one runs does nothing", async () => {
    const denied = setup(async () => {
      throw new Error("cancelled");
    });
    expect(await denied.capture.start()).toEqual({ stream: null, denied: true });
    expect(denied.capture.busy).toBe(false);

    const { stream } = share();
    const opened = vi.fn(async () => stream as unknown as MediaStream);
    const running = setup(opened);
    await running.capture.start();
    expect(await running.capture.start()).toEqual({ stream: null, denied: false });
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("a stream the page no longer wants is stopped at once", async () => {
    const { stream, track } = share();
    const { capture } = setup(async () => stream as unknown as MediaStream);
    expect(await capture.start(() => false)).toEqual({ stream: null, denied: false });
    expect(track.readyState).toBe("ended");
    expect(capture.sharing).toBe(false);
  });
});

import { describe, expect, it, vi } from "vitest";
import { CallCapture, isProcessed, planMic, type HeadphonesAnswer, type MicMode, type MicPlan } from "../../src/web/lib/call-capture.js";

describe("planMic: which microphone the call sends", () => {
  type Case = { name: string; mode: MicMode; headphones: HeadphonesAnswer; recordedProcessed: boolean | null; plan: MicPlan };
  const processed: MicPlan = { route: "processed", joinMuted: false, notice: null };
  const rawClone: MicPlan = { route: "raw-clone", joinMuted: false, notice: null };
  const sharedProcessing: MicPlan = { route: "raw-clone", joinMuted: true, notice: "useHeadphones" };

  const cases: Case[] = [
    // A call-only device has no recording to protect: always the processed capture, never muted, never nagged.
    ...(["unset", "yes", "no"] as const).flatMap((headphones) =>
      ([null, false, true] as const).map((recordedProcessed): Case => ({ name: `callOnly, headphones ${headphones}, recorded ${String(recordedProcessed)}`, mode: "callOnly", headphones, recordedProcessed, plan: processed })),
    ),
    // A recording device, headphones or not: a separate processed capture (S-1218: the raw clone sent a hissing, quiet microphone as it
    // was), unless the browser shared its processing with the recorded track.
    ...(["unset", "no", "yes"] as const).flatMap((headphones): Case[] => [
      { name: `recorded, headphones ${headphones}, recorded settings not known yet`, mode: "recorded", headphones, recordedProcessed: null, plan: processed },
      { name: `recorded, headphones ${headphones}, recorded track raw`, mode: "recorded", headphones, recordedProcessed: false, plan: processed },
    ]),
    // Shared processing: the clone is the only capture there is. With headphones it is safe to send; without, it joins muted and says why.
    { name: "recorded, headphones yes, recorded track processed", mode: "recorded", headphones: "yes", recordedProcessed: true, plan: rawClone },
    ...(["unset", "no"] as const).map((headphones): Case => ({ name: `recorded, headphones ${headphones}, recorded track processed`, mode: "recorded", headphones, recordedProcessed: true, plan: sharedProcessing })),
  ];

  it.each(cases)("$name", ({ mode, headphones, recordedProcessed, plan }) => {
    expect(planMic({ mode, headphones, recordedProcessed })).toEqual(plan);
  });

  it("does not join muted or warn before the recorded settings are known (null is not true)", () => {
    const plan = planMic({ mode: "recorded", headphones: "no", recordedProcessed: null });
    expect(plan.joinMuted).toBe(false);
    expect(plan.notice).toBeNull();
  });
});

describe("isProcessed", () => {
  it.each([
    [{}, false],
    [{ deviceId: "mic" }, false],
    [{ echoCancellation: false, noiseSuppression: false, autoGainControl: false }, false],
    [{ echoCancellation: true, noiseSuppression: false, autoGainControl: false }, true],
    [{ echoCancellation: false, noiseSuppression: true, autoGainControl: false }, true],
    [{ echoCancellation: false, noiseSuppression: false, autoGainControl: true }, true],
    [{ echoCancellation: true, noiseSuppression: true, autoGainControl: true }, true],
    // a browser that does not report a setting says nothing about it
    [{ echoCancellation: undefined, noiseSuppression: false }, false],
  ] as const)("%j -> %s", (settings, expected) => {
    expect(isProcessed(settings)).toBe(expected);
  });
});

// ---- CallCapture -------------------------------------------------------------

/** A microphone track: an EventTarget, like the real one, that can end by itself (unplugged device). */
class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  constructor(private readonly settings: MediaTrackSettings = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }) {
    super();
  }
  getSettings(): MediaTrackSettings {
    return this.settings;
  }
  stop(): void {
    this.readyState = "ended"; // like the real one, stop() does not fire "ended"
  }
  /** The device went away. */
  unplug(): void {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

class FakeStream {
  constructor(readonly tracks: FakeTrack[]) {}
  getTracks(): MediaStreamTrack[] {
    return this.tracks as unknown as MediaStreamTrack[];
  }
  getAudioTracks(): MediaStreamTrack[] {
    return this.tracks as unknown as MediaStreamTrack[];
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise continuations run, without a timer. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function asStream(stream: FakeStream): MediaStream {
  return stream as unknown as MediaStream;
}

interface Opened {
  deviceId: string | undefined;
  noiseSuppression: boolean;
  answer: Deferred<MediaStream>;
}

/** A capture whose `open` is controlled by the test: every call is recorded and answered by hand. */
function harness() {
  const opened: Opened[] = [];
  const onChange = vi.fn();
  const capture = new CallCapture({
    open: (deviceId, noiseSuppression) => {
      const answer = deferred<MediaStream>();
      opened.push({ deviceId, noiseSuppression, answer });
      return answer.promise;
    },
    onChange,
  });
  /** The nth open call; the test must have triggered it. */
  const nth = (index: number): Opened => {
    const entry = opened[index];
    if (!entry) throw new Error(`open was not called ${index + 1} time(s)`);
    return entry;
  };
  return { capture, opened, onChange, nth };
}

describe("CallCapture", () => {
  it("opens nothing until a device is asked for, then opens that device once and reports the live track", async () => {
    const h = harness();
    expect(h.opened).toHaveLength(0);
    expect(h.capture.track).toBeNull();
    expect(h.capture.key).toBeNull();
    expect(h.capture.settings).toBeNull();
    expect(h.capture.failed).toBeNull();

    h.capture.want("mic-a");
    expect(h.opened.map((entry) => entry.deviceId)).toEqual(["mic-a"]);
    expect(h.capture.track).toBeNull(); // still opening
    expect(h.onChange).not.toHaveBeenCalled();

    const track = new FakeTrack({ echoCancellation: true, noiseSuppression: false, autoGainControl: false });
    h.nth(0).answer.resolve(asStream(new FakeStream([track])));
    await settle();

    expect(h.capture.track).toBe(track);
    expect(h.capture.key).toBe("processed:mic-a:1");
    expect(h.capture.settings).toEqual({ echoCancellation: true, noiseSuppression: false, autoGainControl: false });
    expect(h.onChange).toHaveBeenCalledTimes(1);
  });

  it("asking again for the same device does nothing, while it opens and after it is open; the key stays the same", async () => {
    const h = harness();
    h.capture.want("mic-a");
    h.capture.want("mic-a");
    expect(h.opened).toHaveLength(1);
    h.nth(0).answer.resolve(asStream(new FakeStream([new FakeTrack()])));
    await settle();
    const key = h.capture.key;
    h.capture.want("mic-a");
    expect(h.opened).toHaveLength(1);
    expect(h.capture.key).toBe(key);
    expect(h.onChange).toHaveBeenCalledTimes(1);
  });

  it("the other browser noise suppression replaces the capture with a new key; the same again does nothing", async () => {
    const h = harness();
    h.capture.want("mic-a", false);
    h.nth(0).answer.resolve(asStream(new FakeStream([new FakeTrack()])));
    await settle();
    const first = h.capture.track;
    expect(h.capture.key).toBe("processed:mic-a:1");
    h.capture.want("mic-a", true);
    expect(first?.readyState).toBe("ended");
    h.nth(1).answer.resolve(asStream(new FakeStream([new FakeTrack()])));
    await settle();
    h.capture.want("mic-a", true);
    expect(h.opened.map((entry) => [entry.deviceId, entry.noiseSuppression])).toEqual([
      ["mic-a", false],
      ["mic-a", true],
    ]);
    expect(h.capture.key).toBe("processed:mic-a:2");
  });

  it("the default device (undefined) is a device like any other, not 'nothing asked for'", async () => {
    const h = harness();
    h.capture.want(undefined);
    h.capture.want(undefined);
    expect(h.opened.map((entry) => entry.deviceId)).toEqual([undefined]);
    h.nth(0).answer.resolve(asStream(new FakeStream([new FakeTrack()])));
    await settle();
    expect(h.capture.key).toBe("processed:default:1");
    h.capture.want("mic-a"); // and switching from it to a named one replaces it
    expect(h.opened).toHaveLength(2);
  });

  it("another device replaces the capture: the old tracks are stopped at once and the key changes", async () => {
    const h = harness();
    const first = new FakeTrack();
    h.capture.want("mic-a");
    h.nth(0).answer.resolve(asStream(new FakeStream([first])));
    await settle();
    const firstKey = h.capture.key;
    h.onChange.mockClear();

    h.capture.want("mic-b");
    expect(first.readyState).toBe("ended");
    expect(h.capture.track).toBeNull();
    expect(h.capture.key).toBeNull();
    expect(h.onChange).toHaveBeenCalledTimes(1); // the consumer must drop its clone of the old capture

    const second = new FakeTrack();
    h.nth(1).answer.resolve(asStream(new FakeStream([second])));
    await settle();
    expect(h.capture.track).toBe(second);
    expect(h.capture.key).toBe("processed:mic-b:2");
    expect(h.capture.key).not.toBe(firstKey);
    expect(h.onChange).toHaveBeenCalledTimes(2);
  });

  it("a result that arrives after a newer want is stopped and ignored, whatever the order of arrival", async () => {
    // the older request answers last
    const late = harness();
    late.capture.want("mic-a");
    late.capture.want("mic-b");
    const winner = new FakeTrack();
    late.nth(1).answer.resolve(asStream(new FakeStream([winner])));
    await settle();
    expect(late.capture.track).toBe(winner);
    const stale = new FakeTrack();
    const staleOther = new FakeTrack();
    late.nth(0).answer.resolve(asStream(new FakeStream([stale, staleOther])));
    await settle();
    expect(stale.readyState).toBe("ended");
    expect(staleOther.readyState).toBe("ended");
    expect(winner.readyState).toBe("live");
    expect(late.capture.track).toBe(winner);
    expect(late.capture.key).toBe("processed:mic-b:2");

    // the older request answers first
    const early = harness();
    early.capture.want("mic-a");
    early.capture.want("mic-b");
    const old = new FakeTrack();
    early.nth(0).answer.resolve(asStream(new FakeStream([old])));
    await settle();
    expect(old.readyState).toBe("ended");
    expect(early.capture.track).toBeNull();
    expect(early.onChange).not.toHaveBeenCalled();
    const current = new FakeTrack();
    early.nth(1).answer.resolve(asStream(new FakeStream([current])));
    await settle();
    expect(early.capture.track).toBe(current);
  });

  it("a capture that arrives after drop() is stopped and never becomes the track", async () => {
    const h = harness();
    h.capture.want("mic-a");
    h.capture.drop();
    const track = new FakeTrack();
    h.nth(0).answer.resolve(asStream(new FakeStream([track])));
    await settle();
    expect(track.readyState).toBe("ended");
    expect(h.capture.track).toBeNull();
    expect(h.capture.key).toBeNull();
    expect(h.onChange).not.toHaveBeenCalled();
  });

  it("drop() stops a live capture, tells the consumer, and forgets the device so the next want opens again", async () => {
    const h = harness();
    const track = new FakeTrack();
    h.capture.want("mic-a");
    h.nth(0).answer.resolve(asStream(new FakeStream([track])));
    await settle();
    h.onChange.mockClear();

    h.capture.drop();
    expect(track.readyState).toBe("ended");
    expect(h.capture.track).toBeNull();
    expect(h.capture.key).toBeNull();
    expect(h.capture.settings).toBeNull();
    expect(h.onChange).toHaveBeenCalledTimes(1);
    h.capture.drop(); // nothing left to change: quiet
    expect(h.onChange).toHaveBeenCalledTimes(1);

    h.capture.want("mic-a");
    expect(h.opened).toHaveLength(2);
    const again = new FakeTrack();
    h.nth(1).answer.resolve(asStream(new FakeStream([again])));
    await settle();
    expect(h.capture.key).toBe("processed:mic-a:2"); // a new capture is a new key
  });

  it("an open that fails sets `failed` and notifies, without throwing; the same device is not retried, another one clears it", async () => {
    const h = harness();
    h.capture.want("mic-a");
    const denied = new Error("NotAllowedError");
    h.nth(0).answer.reject(denied);
    await settle();
    expect(h.capture.failed).toBe(denied);
    expect(h.capture.track).toBeNull();
    expect(h.onChange).toHaveBeenCalledTimes(1);

    h.capture.want("mic-a");
    expect(h.opened).toHaveLength(1);
    expect(h.capture.failed).toBe(denied);

    h.capture.want("mic-b");
    expect(h.capture.failed).toBeNull();
    expect(h.opened).toHaveLength(2);
    const track = new FakeTrack();
    h.nth(1).answer.resolve(asStream(new FakeStream([track])));
    await settle();
    expect(h.capture.track).toBe(track);
    expect(h.capture.failed).toBeNull();
  });

  it("a failure of an open that was dropped or replaced in the meantime is not reported", async () => {
    const h = harness();
    h.capture.want("mic-a");
    h.capture.want("mic-b");
    h.nth(0).answer.reject(new Error("late failure of the replaced request"));
    await settle();
    expect(h.capture.failed).toBeNull();
    expect(h.onChange).not.toHaveBeenCalled();
    h.capture.drop();
    h.nth(1).answer.reject(new Error("late failure of the dropped request"));
    await settle();
    expect(h.capture.failed).toBeNull();
    expect(h.onChange).not.toHaveBeenCalled();
  });

  it("an open that throws instead of rejecting is also a failure, not an exception", async () => {
    const onChange = vi.fn();
    const boom = new Error("synchronous failure");
    const capture = new CallCapture({
      open: () => {
        throw boom;
      },
      onChange,
    });
    expect(() => capture.want("mic-a")).not.toThrow();
    await settle();
    expect(capture.failed).toBe(boom);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("a stream without an audio track is a failure and its tracks are stopped", async () => {
    const h = harness();
    h.capture.want("mic-a");
    h.nth(0).answer.resolve(asStream(new FakeStream([])));
    await settle();
    expect(h.capture.track).toBeNull();
    expect(h.capture.failed).toBeInstanceOf(Error);
    expect(h.onChange).toHaveBeenCalledTimes(1);
  });

  it("a track that ends by itself (device unplugged) is no longer the track, and the consumer is told", async () => {
    const h = harness();
    const track = new FakeTrack();
    h.capture.want("mic-a");
    h.nth(0).answer.resolve(asStream(new FakeStream([track])));
    await settle();
    h.onChange.mockClear();

    track.unplug();
    expect(h.capture.track).toBeNull();
    expect(h.capture.key).toBeNull();
    expect(h.capture.settings).toBeNull();
    expect(h.capture.failed).toBeNull();
    expect(h.onChange).toHaveBeenCalledTimes(1);

    // not reopened behind the consumer's back; drop() then want() is the way to try again
    h.capture.want("mic-a");
    expect(h.opened).toHaveLength(1);
    h.capture.drop();
    h.capture.want("mic-a");
    expect(h.opened).toHaveLength(2);
  });

  it("a track that ends after drop() or a replacement does not notify", async () => {
    const h = harness();
    const first = new FakeTrack();
    h.capture.want("mic-a");
    h.nth(0).answer.resolve(asStream(new FakeStream([first])));
    await settle();
    h.capture.want("mic-b");
    h.onChange.mockClear();
    first.unplug();
    expect(h.onChange).not.toHaveBeenCalled();

    const second = new FakeTrack();
    h.nth(1).answer.resolve(asStream(new FakeStream([second])));
    await settle();
    h.capture.drop();
    h.onChange.mockClear();
    second.unplug();
    expect(h.onChange).not.toHaveBeenCalled();
  });
});

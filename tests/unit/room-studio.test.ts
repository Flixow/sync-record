import { afterEach, describe, expect, it } from "vitest";
import type { RosterEntry, StudioFallback } from "../../src/shared/protocol.js";
import type { StudioEngine, StudioEngineEvents } from "../../src/web/lib/studio-pipeline.js";
import type { Harness } from "./room-harness.js";
import { FakeTrack, createHarness, recordingTake, settle, until } from "./room-harness.js";

let h: Harness | null = null;
afterEach(() => {
  h?.room.dispose();
  h = null;
});

function fakeEngine(sink: StudioEngineEvents[]): (events: StudioEngineEvents) => StudioEngine {
  return (events) => {
    sink.push(events);
    return {
      ready: true,
      callTrack: new FakeTrack("video") as unknown as MediaStreamTrack,
      setBackground: () => undefined,
      setSource: () => undefined,
      openRecording: () => new FakeTrack("video") as unknown as MediaStreamTrack,
      setRecordingEvery: () => undefined,
      armRecording: () => Promise.resolve(),
      noteCameraStart: () => undefined,
      beginRecording: () => Promise.resolve(null),
      closeRecording: () => undefined,
      dispose: () => undefined,
    };
  };
}

const studioRecorders = (harness: Harness) => harness.recorders.filter((recorder) => recorder.kind === "studio");

describe("a studio recorder that finishes starting as the take ends", () => {
  it("is stopped and deleted, never listed or declared, and the take's other tracks end as usual", async () => {
    const engines: StudioEngineEvents[] = [];
    h = createHarness({ createStudio: fakeEngine(engines), settings: { studio: "loft" } });
    await h.room.init();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.hooks.beforeStudioRecorder = () => gate;
    h.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => h!.room.phase === "recording" && h!.recorders.length >= 2, "raw recorders started");
    await settle();

    await h.room.stopMine("stopped"); // the take ends while the studio recorder is still starting
    expect(h.room.phase).not.toBe("recording");
    release();
    await settle();

    const studio = studioRecorders(h);
    expect(studio).toHaveLength(1);
    expect(studio[0]!.active).toBe(false);
    expect(h.room.recordings.some((recording) => recording.meta.kind === "studio")).toBe(false);
    expect(h.collector.requests.filter((request) => request.method === "POST" && request.path.endsWith("/tracks") && (request.body as { kind?: string }).kind === "studio")).toHaveLength(0);
  });
});

describe("the start of a studio recording (ADR 0001, D18, Sync)", () => {
  it("arms the recording output before the studio recorder starts, and only the studio recorder is placed against the camera recording by its first frame", async () => {
    const engines: StudioEngineEvents[] = [];
    const calls: string[] = [];
    const engine = fakeEngine(engines);
    h = createHarness({
      createStudio: (events) => ({ ...engine(events), armRecording: () => (calls.push("arm"), Promise.resolve()),
        beginRecording: (cameraCallMs) => (calls.push(`begin:${cameraCallMs}`), Promise.resolve({ timestampUs: 1_000_000, cameraFirstTimestampUs: 400_000, cameraCallTimestampUs: 390_000, intervalMs: 50 })),
      }),
      settings: { studio: "loft" },
    });
    await h.room.init();
    h.hooks.beforeStudioRecorder = async () => void calls.push("start");
    h.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => h!.room.phase === "recording" && studioRecorders(h!).length === 1, "studio recorder started");
    await settle();

    expect(calls.slice(0, 2)).toEqual(["arm", "start"]);
    const studio = studioRecorders(h);
    expect(studio.every((recorder) => (recorder as unknown as { init: { cameraOffset?: () => Promise<number | null> } }).init.cameraOffset !== undefined)).toBe(true);
    expect(await (studio[0] as unknown as { init: { cameraOffset: () => Promise<number | null> } }).init.cameraOffset()).toBe(600); // its first frame is 600 ms into the camera file (frame timestamps 1_000_000 and 400_000 us)
    expect(calls).toContain("begin:1"); // the call time of the camera recording the segment goes beside
    const raw = h.recorders.filter((recorder) => recorder.kind !== "studio");
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.every((recorder) => (recorder as unknown as { init: { cameraOffset?: unknown } }).init.cameraOffset === undefined)).toBe(true);
  });
});

describe("fallback notices", () => {
  const entry = (patch: Partial<RosterEntry> & { participantId: string }): RosterEntry =>
    ({ name: patch.participantId, host: false, online: true, status: "active", state: "idle", kinds: [], seat: 1, ...patch }) as RosterEntry;
  const fb = (level: StudioFallback["level"], reason: StudioFallback["reason"] = "overload"): StudioFallback => ({ level, reason, sinceClientMs: 1 }) as StudioFallback;
  const studioNotices = (harness: Harness) => harness.room.notices.filter((notice) => notice.key?.startsWith("studio-fallback:"));

  async function host(): Promise<Harness> {
    h = createHarness({ createStudio: fakeEngine([]), settings: { studio: "loft" } });
    await h.room.init();
    return h;
  }

  it("shows the host one line per participant: the next step replaces the older one, a recovery removes it", async () => {
    const harness = await host();
    const send = (roster: RosterEntry[]) => {
      harness.events.emit({ type: "roster", roster });
    };
    send([entry({ participantId: "p1-host", host: true, seat: 0 }), entry({ participantId: "g1", name: "Ala", studioFallback: fb("recording-reduced") }), entry({ participantId: "g2", name: "Ola", studioFallback: fb("recording-reduced") })]);
    await settle();
    expect(studioNotices(harness)).toHaveLength(2);

    send([entry({ participantId: "p1-host", host: true, seat: 0 }), entry({ participantId: "g1", name: "Ala", studioFallback: fb("recording-off") }), entry({ participantId: "g2", name: "Ola", studioFallback: fb("recording-reduced") })]);
    await settle();
    const after = studioNotices(harness);
    expect(after).toHaveLength(2);
    expect(after.filter((notice) => notice.text.includes("Ala"))).toHaveLength(1);
    expect(after.find((notice) => notice.text.includes("Ala"))!.text).toContain("stopped");

    send([entry({ participantId: "p1-host", host: true, seat: 0 }), entry({ participantId: "g1", name: "Ala" }), entry({ participantId: "g2", name: "Ola", studioFallback: fb("recording-reduced") })]);
    await settle();
    expect(studioNotices(harness).map((notice) => notice.text.includes("Ola"))).toEqual([true]);
  });

  it("tells a call-only participant nothing about a recording, and nothing at all before the studio is off in the call", async () => {
    const harness = await host();
    const send = (level: StudioFallback["level"]) => harness.events.emit({ type: "roster", roster: [entry({ participantId: "p1-host", host: true, seat: 0 }), entry({ participantId: "g1", name: "Ala", callOnly: true, studioFallback: fb(level) })] });
    send("recording-reduced");
    await settle();
    expect(studioNotices(harness)).toHaveLength(0);
    send("call-off");
    await settle();
    const [only] = studioNotices(harness);
    expect(only!.text).toContain("Ala");
    expect(only!.text.toLowerCase()).not.toContain("recording");
  });
});

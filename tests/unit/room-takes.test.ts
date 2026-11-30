import { afterEach, describe, expect, it, vi } from "vitest";
import type { Harness } from "./room-harness.js";
import { createHarness, idleTake, recordingTake, settle, until } from "./room-harness.js";

let h: Harness | null = null;
afterEach(() => {
  h?.room.dispose();
  h = null; // the browser stubs stay: uploads and timers of this room may still be winding down
});

/** A room that is ready to record: the microphone is allowed (the permission query says granted), and that is all a recording needs. */
async function readyRoom(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  h = createHarness(options);
  await h.room.init();
  return h;
}

const kindsOf = (harness: Harness): string[] => harness.recorders.map((recorder) => recorder.kind).sort();

describe("a take that starts while the participant is ready", () => {
  it("starts recording by itself, exactly once, even when the event repeats or the stream replays it", async () => {
    const harness = await readyRoom();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording", "recording");
    expect(kindsOf(harness)).toEqual(["audio", "camera"]);
    expect(harness.room.takeNotice).toBeNull();

    // duplicate event, then a reconnect replay of the same take
    harness.events.emit({ type: "take", take: recordingTake(1) });
    harness.events.onopen?.();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await settle();
    expect(harness.recorders).toHaveLength(2);
    expect(harness.collector.count("POST", "/tracks")).toBe(2);
  });

  it("does not need the screen picker, and records no screen when nothing is shared", async () => {
    const harness = await readyRoom();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    expect(harness.opened.screen).toBe(0);
    expect(kindsOf(harness)).not.toContain("screen");
  });

  it("a replay of the take the participant stopped by hand does not restart it, a late manual start works", async () => {
    const harness = await readyRoom();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    await harness.room.stopMine("stopped");
    expect(harness.room.phase).toBe("setup");
    // the stream reconnects and replays the running take, this time as a "new" state of the same take (a later server sample)
    harness.events.emit({ type: "take", take: { ...recordingTake(1), startedAtServerMs: 50_001 } });
    await settle();
    expect(harness.recorders).toHaveLength(2); // still only the first run
    expect(harness.room.takeNotice).toMatchObject({ takeNumber: 1, missing: [] }); // the Start button is what is left

    await harness.room.start(); // the late start
    expect(harness.room.phase).toBe("recording");
    expect(harness.recorders).toHaveLength(4);
    expect(harness.room.takeNotice).toBeNull();
  });
});

describe("a take that starts while the participant is not ready", () => {
  it("shows since when it runs and what is missing, records nothing, and starts by itself once the microphone opens", async () => {
    h = createHarness();
    // the browser has not been asked for the microphone yet
    vi.stubGlobal("navigator", { ...navigator, permissions: { query: async () => ({ state: "prompt" }) } });
    await h.room.init();
    h.events.emit({ type: "take", take: recordingTake(3, 777) });
    await settle();
    expect(h.recorders).toHaveLength(0);
    const notice = h.room.takeNotice;
    expect(notice?.takeNumber).toBe(3);
    expect(notice?.sinceServerMs).toBe(777);
    expect(notice?.missing).toHaveLength(1); // only the microphone
    expect(h.room.phase).toBe("setup");

    // the person allows the microphone: the running take starts for them without another click
    await h.room.requestPermissions();
    await until(() => h?.room.phase === "recording", "recording");
    expect(h.collector.count("POST", "/tracks")).toBe(2);
    expect(h.room.takeNotice).toBeNull();
  });

  it("a participant who joins late and is ready starts at once from the take in the session view", async () => {
    h = createHarness({ take: recordingTake(2) });
    // the permission query says granted: ready after init, and the take of the view starts by itself
    await h.room.init();
    await until(() => h?.room.phase === "recording", "recording");
    expect(h.room.session.take.number).toBe(2);
    h.events.emit({ type: "take", take: idleTake(2) });
    await until(() => h?.room.phase === "setup", "stopped");
    h.events.emit({ type: "take", take: recordingTake(3) }); // the next take starts: ready, so it starts again
    await until(() => h?.room.phase === "recording", "recording again");
    expect(h.room.session.take.number).toBe(3);
  });
});

describe("a take that stops", () => {
  it("ends everyone's recorders with takeStopped, goes back to setup with devices re-opened and the call still connected", async () => {
    const harness = await readyRoom({ callEnabled: true });
    await harness.room.joinConversation();
    expect(harness.room.call?.connected).toBe(true);
    const micOpens = harness.opened.mic;

    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    harness.events.emit({ type: "take", take: idleTake(1) });
    await until(() => harness.room.phase === "setup" && harness.room.missingToStart.length === 0, "back in setup, devices open");

    expect(harness.recorders.map((recorder) => recorder.endReason)).toEqual(["takeStopped", "takeStopped"]);
    expect(harness.room.call?.connected).toBe(true); // I1: the conversation never noticed
    expect(harness.opened.mic).toBeGreaterThan(micOpens); // the previews were opened again
    expect(harness.room.phase).not.toBe("finished"); // finished means the session ended only

    // the next take starts again without any click
    harness.events.emit({ type: "take", take: recordingTake(2) });
    await until(() => harness.room.phase === "recording" && harness.recorders.length === 4);
    await harness.room.stopMine("stopped");
    await until(() => harness.room.phase === "setup");
  });

  it("an idle event that arrives while the start is still opening devices stops that start's recorders, not the other way round", async () => {
    const harness = await readyRoom();
    let release!: () => void;
    harness.collector.clockGate = new Promise<void>((resolve) => {
      release = resolve; // the start waits for its clock handshake
    });
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.starting, "start in flight");
    harness.events.emit({ type: "take", take: idleTake(1) });
    await settle();
    expect(harness.recorders).toHaveLength(0);
    release();
    await until(() => harness.recorders.length === 2 && harness.recorders.every((recorder) => !recorder.active) && harness.room.phase === "setup", "all stopped");
    expect(harness.recorders.map((recorder) => recorder.endReason)).toEqual(["takeStopped", "takeStopped"]);
  });

  it("ends the session: everything stops with sessionEnded and the phase is finished", async () => {
    const harness = await readyRoom();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    harness.events.emit({ type: "ended" });
    await until(() => harness.room.phase === "finished");
    expect(harness.recorders.map((recorder) => recorder.endReason)).toEqual(["sessionEnded", "sessionEnded"]);
  });
});

describe("a device that is not recorded (call only)", () => {
  it("is not refused, captures with echo cancellation, ignores takes and never touches recording machinery", async () => {
    const harness = createHarness({ callEnabled: true, recordingMissing: ["OPFS", "Chromium-based browser"] });
    h = harness;
    expect(harness.room.mode).toBe("callOnly");
    expect(harness.room.missingFeatures).toEqual([]);
    await harness.room.init();
    expect(harness.room.lock).toBe("held");
    expect(harness.opened.mic).toBe(0);
    expect(harness.opened.processedMic).toBeGreaterThan(0);

    harness.room.setHeadphones("yes");
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await settle();
    await harness.room.start();
    expect(harness.recorders).toHaveLength(0);
    expect(harness.room.takeNotice).toBeNull();
    expect(harness.room.missingToStart).toHaveLength(1); // the "this device is not recorded" notice
    // the roster says "call only" once, with no recording state at all
    const statuses = harness.collector.requests.filter((request) => request.method === "POST" && request.path === "/status");
    expect(statuses.map((request) => request.body)).toEqual([{ state: "idle", kinds: [], callOnly: true }]);

    await harness.room.joinConversation();
    expect(harness.room.call?.connected).toBe(true);
    expect(harness.livekit.publications.map((p) => p.source)).toContain("microphone");
    expect(harness.room.session.take.number).toBe(1);
  });

  it("without a conversation on the server it is as unsupported as before", async () => {
    const harness = createHarness({ callEnabled: false, recordingMissing: ["OPFS"] });
    h = harness;
    await harness.room.init();
    expect(harness.room.mode).toBe("unsupported");
    expect(harness.room.missingFeatures).toEqual(["OPFS"]);
  });

  it("a browser with neither recording nor WebRTC is unsupported from the start", () => {
    const harness = createHarness({ recordingMissing: ["OPFS"], callMissing: ["WebRTC"] });
    h = harness;
    expect(harness.room.mode).toBe("unsupported");
    expect(harness.room.missingFeatures).toEqual(["OPFS", "WebRTC"]);
  });
});

describe("a participant waiting in the lobby", () => {
  it("checks the devices while it waits, takes no seat, and the clock and the call start by themselves when the host admits them", async () => {
    const harness = createHarness({ status: "waiting", callEnabled: true });
    h = harness;
    await harness.room.init();
    expect(harness.room.session.status).toBe("waiting");
    // no clock, no presence, no call: only the devices are open, so the person can check their camera and microphone while they wait
    expect(harness.collector.requests.map((request) => `${request.method} ${request.path}`)).toEqual(["GET /"]);
    expect(harness.room.permission).toBe("granted");
    const opened = harness.opened.mic;
    expect(opened).toBeGreaterThan(0);
    expect(harness.room.call).toBeNull();
    // a take that starts meanwhile is none of their business
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await settle();
    expect(harness.recorders).toHaveLength(0);

    harness.collector.status = "active";
    harness.events.emit({ type: "you", status: "active" });
    await until(() => harness.room.call?.connected === true, "admitted and in the call");
    expect(harness.collector.count("POST", "/clock")).toBeGreaterThan(0);
    expect(harness.opened.mic).toBe(opened); // the lobby's devices carry on: nothing is opened a second time
  });
});

describe("a participant the host removed", () => {
  it("stops its recorders with `removed`, leaves the call, shows the removed state and KEEPS uploading what it recorded", async () => {
    const harness = await readyRoom({ callEnabled: true, recordingBytes: 10_000 });
    await harness.room.joinConversation();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    await until(() => harness.collector.tracks.size === 2, "tracks declared");

    harness.collector.status = "removed"; // from now on the collector refuses everything but the data of known tracks
    harness.events.emit({ type: "you", status: "removed" });
    await until(() => harness.recorders.every((recorder) => !recorder.active), "recorders stopped");
    await until(() => [...harness.collector.tracks.values()].every((track) => track.finalized), "finalized after removal");

    expect(harness.room.session.status).toBe("removed");
    expect(harness.recorders.map((recorder) => recorder.endReason)).toEqual(["removed", "removed"]);
    expect([...harness.collector.tracks.values()].map((track) => track.endReason)).toEqual(["removed", "removed"]);
    expect([...harness.collector.tracks.values()].every((track) => track.received === 10_000)).toBe(true);
    expect(harness.room.call?.state).toBe("off");
    expect(harness.room.phase).not.toBe("finished");
    // a removed participant is no longer asked for a clock sample or a presence update, and devices are not re-opened
    const before = harness.opened.mic;
    harness.events.emit({ type: "take", take: recordingTake(2) });
    await settle();
    expect(harness.recorders).toHaveLength(2);
    expect(harness.opened.mic).toBe(before);
    expect(harness.room.takeNotice).toBeNull();
  });

  it("opening the page again as a removed participant uploads what is still on the device and starts nothing", async () => {
    const harness = createHarness({ status: "removed" });
    h = harness;
    await harness.room.init();
    expect(harness.room.session.status).toBe("removed");
    expect(harness.opened.mic).toBe(0);
    expect(harness.room.call).toBeNull();
  });
});

describe("leaving the session", () => {
  it("is offered only when nothing is recording or uploading, and frees the seat", async () => {
    const harness = await readyRoom({ callEnabled: true });
    await harness.room.joinConversation();
    expect(harness.room.canLeave).toBe(true);
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    expect(harness.room.canLeave).toBe(false);
    harness.events.emit({ type: "take", take: idleTake(1) }); // the take ends: uploads run at full speed
    await until(() => harness.room.phase === "setup" && !harness.room.uploader.busy(), "stopped and uploaded");
    expect(harness.room.canLeave).toBe(true);

    await harness.room.leaveSession();
    expect(harness.collector.count("POST", "/leave")).toBe(1);
    expect(harness.room.session.status).toBe("left");
    expect(harness.room.call?.state).toBe("off");
  });
});

describe("host actions", () => {
  it("use the API routes of the ADR and mirror the answers", async () => {
    const harness = createHarness();
    h = harness;
    await harness.room.init();
    const answers = new Map<string, unknown>([
      ["POST /take/start", { take: recordingTake(1) }],
      ["POST /take/stop", { take: idleTake(1) }],
      ["PATCH /settings", { settings: { lobby: false, locked: true } }],
    ]);
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const key = `${init?.method} ${input.replace("/api/sessions/sess-123456", "")}`;
      harness.collector.requests.push({ method: init?.method ?? "GET", path: input.replace("/api/sessions/sess-123456", ""), body: init?.body ?? null });
      const body = answers.get(key) ?? { participantId: "p2", status: "active", seatsUsed: 2, muted: ["p2"] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });

    await harness.room.setLobby(false);
    expect(harness.room.session.settings).toEqual({ lobby: false, locked: true });
    await harness.room.setLocked(true);
    await harness.room.startTake();
    expect(harness.room.session.take.state).toBe("recording");
    await harness.room.stopTake();
    expect(harness.room.session.take.state).toBe("idle");
    await harness.room.admit("p2");
    await harness.room.deny("p3");
    await harness.room.removeParticipant("p4");
    await harness.room.muteParticipant("p2");
    await harness.room.muteAll();

    const seen = harness.collector.requests.filter((request) => request.path !== "/").map((request) => `${request.method} ${request.path}`);
    expect(seen).toEqual(expect.arrayContaining([
      "PATCH /settings",
      "POST /take/start",
      "POST /take/stop",
      "POST /participants/p2/admit",
      "POST /participants/p3/deny",
      "POST /participants/p4/remove",
      "POST /participants/p2/mute",
      "POST /participants/mute-all",
    ]));
    expect(JSON.parse(String(harness.collector.requests.find((request) => request.path === "/settings")?.body))).toEqual({ lobby: false });
  });

  it("turn a refusal into a notice without changing the mirrored state", async () => {
    const harness = createHarness();
    h = harness;
    await harness.room.init();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "take_running" }), { status: 409, headers: { "content-type": "application/json" } }));
    await harness.room.startTake();
    expect(harness.room.session.take.state).toBe("idle");
    expect(harness.room.notices.at(-1)?.text).toBe("A take is already running.");
  });
});

describe("nothing is recorded outside a take", () => {
  it("start() without a running take does nothing: the late start belongs to a take that is running", async () => {
    const harness = createHarness();
    await harness.room.init();
    await harness.room.requestPermissions();
    expect(harness.room.missingToStart).toEqual([]);

    await harness.room.start();
    await settle(5);
    expect(harness.recorders).toHaveLength(0);
    expect(harness.room.phase).toBe("setup");
    harness.room.dispose();
  });

  it("asks for nothing but the microphone: no consent and no headphones answer stand in the way", async () => {
    const harness = createHarness();
    vi.stubGlobal("navigator", { ...navigator, permissions: { query: async () => ({ state: "prompt" }) } });
    await harness.room.init();
    expect(harness.room.missingToStartKeys).toEqual(["mic"]);
    await harness.room.requestPermissions();
    expect(harness.room.headphones).toBe("unset");
    expect(harness.room.missingToStartKeys).toEqual([]);
    harness.room.dispose();
  });
});

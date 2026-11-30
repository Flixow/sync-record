import { afterEach, describe, expect, it, vi } from "vitest";
import type { RosterEntry } from "../../src/shared/protocol.js";
import { createHarness, idleTake, recordingTake, settle, until, type Harness } from "./room-harness.js";

let h: Harness | null = null;
afterEach(() => {
  h?.room.dispose();
  h = null;
});

const guestEntry = { micId: "mic1", camId: "cam0", wantCamera: true, headphones: "yes" } as const;
const person = (id: string, host = false): RosterEntry => ({ participantId: id, name: id, host, status: "active", online: true, state: "idle", kinds: [] }) as RosterEntry;

describe("joining through the pre-join screen", () => {
  it("is in the conversation, heard and recording-ready, without another click, and keeps the headphones answer", async () => {
    h = createHarness({ guest: true, callEnabled: true, entry: guestEntry });
    await h.room.init();
    await until(() => h?.room.call?.connected === true, "in the call");
    expect(h.room.headphones).toBe("yes");
    expect(h.room.headphonesAuto).toBe(false);
    expect(h.room.missingToStart).toEqual([]);
    expect(h.livekit.publications.map((item) => item.source)).toContain("microphone");
  });

  it("opens the devices of somebody who just allowed them on the pre-join screen, whatever the browser's permission query says", async () => {
    h = createHarness({ guest: true, entry: guestEntry });
    vi.stubGlobal("navigator", { ...navigator, permissions: { query: async () => ({ state: "prompt" }) } });
    await h.room.init();
    expect(h.room.permission).toBe("granted");
    expect(h.room.missingToStart).toEqual([]);
  });

  it("leaves the devices closed on a page that was opened without the pre-join screen until the browser allows them", async () => {
    h = createHarness({ guest: true });
    vi.stubGlobal("navigator", { ...navigator, permissions: { query: async () => ({ state: "prompt" }) } });
    await h.room.init();
    expect(h.room.permission).toBe("unknown");
    expect(h.room.missingToStart).toHaveLength(1);
  });

  it("does not join a conversation the person has not entered: a reload keeps the click", async () => {
    h = createHarness({ guest: true, callEnabled: true });
    await h.room.init();
    await settle();
    expect(h.room.call?.state).toBe("off");
  });

  it("starts recording again by itself on a page reloaded in the middle of a take, since the microphone is allowed and nothing else is asked", async () => {
    h = createHarness({ guest: true, callEnabled: true, take: recordingTake(1) });
    await h.room.init();
    await until(() => h?.room.phase === "recording", "recording");
    expect(h.recorders.map((recorder) => recorder.kind).sort()).toEqual(["audio", "camera"]);
  });

  it("asks to join: waits with its devices open, then joins the conversation by itself when admitted", async () => {
    h = createHarness({ guest: true, callEnabled: true, status: "waiting", entry: guestEntry });
    await h.room.init();
    expect(h.room.permission).toBe("granted");
    expect(h.room.call).toBeNull();

    h.collector.status = "active";
    h.events.emit({ type: "you", status: "active" });
    await until(() => h?.room.call?.connected === true, "admitted and in the call");
    expect(h.room.headphones).toBe("yes");
  });

  it("records the running take it joined, as soon as it has a seat", async () => {
    h = createHarness({ guest: true, callEnabled: true, take: recordingTake(1), entry: guestEntry });
    await h.room.init();
    await until(() => h?.room.phase === "recording", "recording");
    expect(h.recorders.map((recorder) => recorder.kind).sort()).toEqual(["audio", "camera"]);
  });
});

describe("the host's auto take", () => {
  const withSecond = async (settings: { autoTake: boolean }, take = idleTake(0)): Promise<Harness> => {
    const harness = createHarness({ callEnabled: true, settings: { lobby: false, ...settings }, take });
    h = harness;
    harness.collector.seatsUsed = 1;
    harness.collector.roster = [person("p1-host", true)];
    await harness.room.init();
    await settle();
    expect(harness.collector.count("POST", "/take/start")).toBe(0); // alone in the room: nothing starts
    harness.collector.roster = [person("p1-host", true), person("p2")];
    harness.events.emit({ type: "roster", roster: harness.collector.roster });
    await settle();
    return harness;
  };

  it("starts the first take when the second person has a seat, and the host records it", async () => {
    const harness = await withSecond({ autoTake: true });
    expect(harness.collector.count("POST", "/take/start")).toBe(1);
    await until(() => harness.room.phase === "recording", "host records");
  });

  it("starts one take only: a take the host stopped stays stopped when somebody else comes", async () => {
    const harness = await withSecond({ autoTake: true });
    harness.collector.take = idleTake(1);
    harness.events.emit({ type: "take", take: idleTake(1) });
    harness.events.emit({ type: "roster", roster: [person("p1-host", true), person("p2"), person("p3")] });
    await settle();
    expect(harness.collector.count("POST", "/take/start")).toBe(1);
  });

  it("does nothing when the host turned it off", async () => {
    const harness = await withSecond({ autoTake: false });
    expect(harness.collector.count("POST", "/take/start")).toBe(0);
  });

  it("does nothing in a session that already ran a take (the host came back after a reload)", async () => {
    const harness = await withSecond({ autoTake: true }, idleTake(2));
    expect(harness.collector.count("POST", "/take/start")).toBe(0);
  });

  it("is the host's alone: a guest never starts a take", async () => {
    h = createHarness({ guest: true, settings: { autoTake: true } });
    await h.room.init();
    h.events.emit({ type: "roster", roster: [person("p1-host", true), person("p2")] });
    await settle();
    expect(h.collector.count("POST", "/take/start")).toBe(0);
  });
});

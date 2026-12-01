import { describe, expect, it } from "vitest";
import type { RosterEntry, TakeView } from "../../src/shared/protocol.js";
import { LONG_TAKE_MS, readinessDot, readinessOf, takeBarModel, type TakeBarFacts } from "../../src/web/lib/take-bar-view-model.js";

const entry = (participantId: string, patch: Partial<RosterEntry> = {}): RosterEntry => ({ participantId, name: participantId, host: false, status: "active", online: true, state: "idle", kinds: [], ...patch });
const idle = (number: number): TakeView => ({ number, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: number ? 1 : null });
const running = (number: number, startedAtServerMs = 1_000): TakeView => ({ number, state: "recording", takeId: `t${number}`, startedAtServerMs, endedAtServerMs: null });

const facts = (patch: Partial<TakeBarFacts> = {}): TakeBarFacts => ({
  viewerIsHost: false,
  viewerId: "me",
  recordedDevice: true,
  active: true,
  ended: false,
  take: idle(0),
  roster: [],
  nowServerMs: 10_000,
  recording: false,
  missingToStart: [],
  speechBanner: false,
  ...patch,
});

describe("readiness of one person", () => {
  it.each([
    ["ready and online", { state: "ready" as const }, "ready"],
    ["idle (setup not finished)", { state: "idle" as const }, "notReady"],
    ["recording", { state: "recording" as const }, "recording"],
    ["recording but the connection dropped: still recording on their computer", { state: "recording" as const, online: false }, "lost"],
    ["ready but offline", { state: "ready" as const, online: false }, "offline"],
    ["a device that is not recorded, whatever else it says", { state: "ready" as const, callOnly: true }, "callOnly"],
    ["stopped after the take", { state: "stopped" as const }, "notReady"],
  ])("%s", (_name, patch, expected) => {
    const defaults = { online: true, state: "idle" as const };
    expect(readinessOf({ ...defaults, ...patch })).toBe(expected);
  });
});

describe("who can start and stop a take", () => {
  it("the host starts when idle and stops when running, never both", () => {
    expect(takeBarModel(facts({ viewerIsHost: true })).host).toMatchObject({ canStart: true, canStop: false });
    expect(takeBarModel(facts({ viewerIsHost: true, take: running(1) })).host).toMatchObject({ canStart: false, canStop: true });
  });
  it("a guest has no host controls at all", () => {
    expect(takeBarModel(facts()).host).toBeNull();
    expect(takeBarModel(facts({ take: running(1) })).host).toBeNull();
  });
  it("a guest on a call-only device has no take bar and no controls", () => {
    const model = takeBarModel(facts({ recordedDevice: false }));
    expect(model.visible).toBe(false);
    expect(model.host).toBeNull();
    expect(model.own).toEqual({ kind: "none" });
  });
  it("the host on a call-only device still starts and stops the takes (and has nothing of their own to record)", () => {
    const idleModel = takeBarModel(facts({ viewerIsHost: true, recordedDevice: false }));
    expect(idleModel.visible).toBe(true);
    expect(idleModel.host).toMatchObject({ canStart: true, canStop: false });
    expect(idleModel.own).toEqual({ kind: "none" });
    const runningModel = takeBarModel(facts({ viewerIsHost: true, recordedDevice: false, take: running(1) }));
    expect(runningModel.host).toMatchObject({ canStart: false, canStop: true });
    expect(runningModel.own).toEqual({ kind: "none" }); // no "you are not recording" banner for a device that never records
  });
  it("nobody sees it once the session ended or when they hold no seat", () => {
    expect(takeBarModel(facts({ ended: true })).visible).toBe(false);
    expect(takeBarModel(facts({ active: false })).visible).toBe(false);
    expect(takeBarModel(facts({ viewerIsHost: true, ended: true })).host?.canStart).toBe(false);
  });
});

describe("what the host is told before starting", () => {
  const hint = (roster: RosterEntry[]) => takeBarModel(facts({ viewerIsHost: true, roster })).host?.hint;
  it("nobody ready: starting is allowed, the host is told what to expect", () => {
    expect(hint([entry("h", { host: true })])).toBe("nobodyReady");
  });
  it("some are not ready", () => {
    expect(hint([entry("h", { host: true, state: "ready" }), entry("g")])).toBe("someNotReady");
    expect(hint([entry("h", { host: true, state: "ready" }), entry("g", { state: "ready", online: false })])).toBe("someNotReady");
  });
  it("everybody ready (call-only devices and people in the lobby do not count against it)", () => {
    expect(hint([entry("h", { host: true, state: "ready" }), entry("c", { callOnly: true }), entry("w", { status: "waiting" })])).toBeNull();
  });
  it("no hint while a take runs", () => {
    expect(takeBarModel(facts({ viewerIsHost: true, take: running(1), roster: [entry("g")] })).host?.hint).toBeNull();
  });
});

describe("who will not be recorded", () => {
  const names = (roster: RosterEntry[], take: TakeView = idle(0)) => takeBarModel(facts({ viewerIsHost: true, viewerId: "h", take, roster })).host?.callOnly;
  it("names the call-only people in the room, so the host does not start believing everybody is recorded", () => {
    const roster = [entry("h", { host: true, state: "ready", name: "Hanna" }), entry("d", { callOnly: true, name: "Dorota" }), entry("e", { callOnly: true, name: "Edek" }), entry("g", { state: "ready", name: "Gosia" })];
    expect(names(roster)).toEqual(["Dorota", "Edek"]);
  });
  it("says nothing about people in the lobby, and nothing when everybody can record", () => {
    expect(names([entry("h", { host: true }), entry("w", { callOnly: true, status: "waiting", name: "Waiting" })])).toEqual([]);
    expect(names([entry("h", { host: true }), entry("g")])).toEqual([]);
  });
  it("stays during a take: somebody on such a device may join while it runs", () => {
    expect(names([entry("h", { host: true }), entry("d", { callOnly: true, name: "Dorota" })], running(1))).toEqual(["Dorota"]);
  });
  it("never lists the host's own call-only device as somebody else who is not recorded", () => {
    expect(names([entry("h", { host: true, callOnly: true, name: "Hanna" })])).toEqual([]);
  });
});

describe("the same dot for the same readiness, in every list", () => {
  it.each([
    ["recording", "dot-rec"],
    ["ready", "dot-on"],
    ["notReady", "dot-off"],
    ["lost", "dot-off"],
    ["offline", "dot-off"],
    ["callOnly", "dot-off"],
  ] as const)("%s", (readiness, dot) => {
    expect(readinessDot(readiness)).toBe(dot);
  });
});

describe("the roster of the take bar", () => {
  it("lists only people who hold a seat and counts each state", () => {
    const model = takeBarModel(facts({ viewerIsHost: true, roster: [entry("a", { state: "ready" }), entry("b"), entry("c", { state: "recording" }), entry("d", { callOnly: true }), entry("w", { status: "waiting" }), entry("x", { status: "removed" })] }));
    expect(model.rows.map((row) => row.participantId)).toEqual(["a", "b", "c", "d"]);
    expect(model.summary).toEqual({ ready: 1, notReady: 1, recording: 1, lost: 0, offline: 0, callOnly: 1 });
  });
});

describe("what a guest is told", () => {
  it("waits for the host while idle", () => {
    expect(takeBarModel(facts()).own).toEqual({ kind: "waitingForHost" });
  });
  it("the host does not wait for themselves", () => {
    expect(takeBarModel(facts({ viewerIsHost: true })).own).toEqual({ kind: "none" });
  });
  it("is told they record while a take runs; the one clock is the take's", () => {
    const model = takeBarModel(facts({ take: running(2, 4_000), nowServerMs: 69_000, recording: true }));
    expect(model.own).toEqual({ kind: "recording" });
    expect(model.elapsedMs).toBe(65_000);
    expect(model.runningNumber).toBe(2);
  });
  it("sees the banner with what is missing when a take runs and they do not record", () => {
    expect(takeBarModel(facts({ take: running(1), missingToStart: ["mic"] })).own).toEqual({ kind: "banner", missing: ["mic"] });
  });
  it("sees the banner with only Start left when nothing is missing", () => {
    expect(takeBarModel(facts({ take: running(1) })).own).toEqual({ kind: "banner", missing: [] });
  });
});

describe("counting takes", () => {
  it.each([
    [idle(0), 0],
    [idle(3), 3],
    [running(1), 0],
    [running(4), 3],
  ])("%j has %i takes behind it", (take, done) => {
    expect(takeBarModel(facts({ take })).takesDone).toBe(done);
  });
});

describe("a take left running", () => {
  it("is a problem for the host only from two hours on: the CPU guard of the post-production holds its jobs meanwhile", () => {
    const start = 1_000;
    const at = (elapsed: number) => takeBarModel(facts({ viewerIsHost: true, take: running(1, start), nowServerMs: start + elapsed }));
    expect(LONG_TAKE_MS).toBe(2 * 60 * 60 * 1000);
    expect(at(LONG_TAKE_MS - 1).longRunning).toBe(false);
    expect(at(LONG_TAKE_MS).longRunning).toBe(true);
    expect(at(LONG_TAKE_MS + 10 * 60 * 1000).elapsedMs).toBe(LONG_TAKE_MS + 600_000);
  });
  it("never has a negative elapsed time when the local clock estimate is behind the server", () => {
    expect(takeBarModel(facts({ take: running(1, 5_000), nowServerMs: 4_000 })).elapsedMs).toBe(0);
  });
  it("has no elapsed time while idle", () => {
    expect(takeBarModel(facts()).elapsedMs).toBeNull();
    expect(takeBarModel(facts()).longRunning).toBe(false);
  });
});

describe("the \"nothing is being recorded\" chip and banner", () => {
  const host = (patch: Partial<TakeBarFacts> = {}): TakeBarFacts => facts({ viewerIsHost: true, ...patch });
  it("a host with no take: the chip, before the first take and between takes", () => {
    expect(takeBarModel(host()).notRecording).toEqual({ chip: true, banner: false });
    expect(takeBarModel(host({ take: idle(2) })).notRecording.chip).toBe(true);
  });
  it("a running take: no chip, the REC chip and the take chip stay as they were", () => {
    const model = takeBarModel(host({ take: running(1), recording: true }));
    expect(model.notRecording).toEqual({ chip: false, banner: false });
    expect(model.own).toEqual({ kind: "recording" });
  });
  it("the banner needs the chip and the speech", () => {
    expect(takeBarModel(host({ speechBanner: true })).notRecording).toEqual({ chip: true, banner: true });
    expect(takeBarModel(host({ speechBanner: true, take: running(1) })).notRecording.banner).toBe(false);
  });
  it("a guest sees nothing, in every state", () => {
    for (const take of [idle(0), idle(2), running(1)]) {
      for (const recording of [false, true]) expect(takeBarModel(facts({ take, recording, speechBanner: true })).notRecording).toEqual({ chip: false, banner: false });
    }
    expect(takeBarModel(facts({ recordedDevice: false, speechBanner: true })).notRecording).toEqual({ chip: false, banner: false });
  });
  it("a host on a call-only device keeps today's texts: no chip", () => {
    expect(takeBarModel(host({ recordedDevice: false, speechBanner: true })).notRecording).toEqual({ chip: false, banner: false });
  });
  it("no chip without a seat or after the end", () => {
    expect(takeBarModel(host({ active: false })).notRecording.chip).toBe(false);
    expect(takeBarModel(host({ ended: true })).notRecording.chip).toBe(false);
  });
});

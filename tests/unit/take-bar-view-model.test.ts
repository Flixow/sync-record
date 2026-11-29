import { describe, expect, it } from "vitest";
import type { RosterEntry, TakeView } from "../../src/shared/protocol.js";
import { LONG_TAKE_MS, readinessOf, takeBarModel, type TakeBarFacts } from "../../src/web/lib/take-bar-view-model.js";

const entry = (participantId: string, patch: Partial<RosterEntry> = {}): RosterEntry => ({ participantId, name: participantId, host: false, status: "active", online: true, state: "idle", kinds: [], ...patch });
const idle = (number: number): TakeView => ({ number, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: number ? 1 : null });
const running = (number: number, startedAtServerMs = 1_000): TakeView => ({ number, state: "recording", takeId: `t${number}`, startedAtServerMs, endedAtServerMs: null });

const facts = (patch: Partial<TakeBarFacts> = {}): TakeBarFacts => ({
  viewerIsHost: false,
  recordedDevice: true,
  active: true,
  ended: false,
  take: idle(0),
  roster: [],
  nowServerMs: 10_000,
  recording: false,
  missingToStart: [],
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
  it("a call-only device has no take bar and no controls", () => {
    const model = takeBarModel(facts({ viewerIsHost: true, recordedDevice: false }));
    expect(model.visible).toBe(false);
    expect(model.host).toMatchObject({ canStart: false, canStop: false });
    expect(model.own).toEqual({ kind: "none" });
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
  it("records since mm:ss when recording during a take", () => {
    const model = takeBarModel(facts({ take: running(2, 4_000), nowServerMs: 69_000, recording: true }));
    expect(model.own).toEqual({ kind: "recordingSince" });
    expect(model.elapsedMs).toBe(65_000);
    expect(model.runningNumber).toBe(2);
  });
  it("sees the banner with what is missing when a take runs and they do not record", () => {
    expect(takeBarModel(facts({ take: running(1), missingToStart: ["consent", "headphones"] })).own).toEqual({ kind: "banner", missing: ["consent", "headphones"] });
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

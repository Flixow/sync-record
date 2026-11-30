import { describe, expect, it } from "vitest";
import type { SessionSettings, TakeView } from "../../src/shared/protocol.js";
import { TakeController, autoTakeDue, sameTake, takeNotice, type TakeFacts } from "../../src/web/lib/take-controller.js";

const recording = (number: number, startedAtServerMs = 1000 * number): TakeView => ({ number, state: "recording", takeId: `take-${number}`, startedAtServerMs, endedAtServerMs: null });
const idle = (number: number): TakeView => ({ number, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: number > 0 ? 5000 : null });

const facts = (over: Partial<TakeFacts> = {}): TakeFacts => ({ mode: "recorded", status: "active", ended: false, ready: true, recording: false, runOpen: false, runTake: null, ...over });
const NOTHING = { stop: false, start: false, adopt: false };

describe("take event handling matrix", () => {
  it("starts a ready participant, and only once per take (duplicate event, replay on reconnect)", () => {
    const controller = new TakeController();
    expect(controller.decide(recording(1), facts())).toEqual({ stop: false, start: true, adopt: false });
    // the recorders are starting/running now; the same event again changes nothing
    expect(controller.decide(recording(1), facts({ recording: true, runTake: 1 }))).toEqual(NOTHING);
    // even while the first start is still opening devices (the room reports recording=true for it)
    expect(controller.decide(recording(1), facts({ recording: true, runTake: 1 }))).toEqual(NOTHING);
  });

  it("does not restart a take the participant stopped by hand when the take is replayed", () => {
    const controller = new TakeController();
    controller.decide(recording(1), facts());
    // the participant pressed Stop: nothing records, still the same take 1
    expect(controller.decide(recording(1), facts({ recording: false, runTake: null }))).toEqual(NOTHING);
    // ... and a manual start of take 1 that the controller never saw as an automatic one is marked too
    const other = new TakeController();
    other.markAttempted(2);
    expect(other.decide(recording(2), facts())).toEqual(NOTHING);
  });

  it("a new take after an idle one starts again", () => {
    const controller = new TakeController();
    expect(controller.decide(recording(1), facts()).start).toBe(true);
    expect(controller.decide(idle(1), facts({ recording: true, runTake: 1 }))).toEqual({ stop: true, start: false, adopt: false });
    expect(controller.decide(recording(2), facts()).start).toBe(true);
  });

  it("a participant who is not ready does not start and the take stays unmarked; a late joiner who is ready starts", () => {
    const controller = new TakeController();
    expect(controller.decide(recording(1), facts({ ready: false }))).toEqual(NOTHING);
    expect(controller.hasAttempted(1)).toBe(false);
    // the room asks again only for a new event or a forced re-evaluation: then a ready participant starts
    expect(controller.decide(recording(1), facts({ ready: true })).start).toBe(true);
    expect(new TakeController().decide(recording(3), facts({ ready: true })).start).toBe(true);
  });

  it("take idle stops recorders that belong to a take, and leaves recordings started outside a take alone", () => {
    const controller = new TakeController();
    expect(controller.decide(idle(1), facts({ recording: true, runTake: 1 })).stop).toBe(true);
    expect(controller.decide(idle(1), facts({ recording: true, runTake: null })).stop).toBe(false);
    expect(controller.decide(idle(1), facts())).toEqual(NOTHING);
  });

  it("recorders started before the host started the take are adopted by it", () => {
    const controller = new TakeController();
    expect(controller.decide(recording(1), facts({ recording: true, runTake: null }))).toEqual({ stop: false, start: false, adopt: true });
  });

  it("recorders of an older take (its idle event was missed) stop, and the new take starts when ready", () => {
    const controller = new TakeController();
    expect(controller.decide(recording(2), facts({ recording: true, runTake: 1 }))).toEqual({ stop: true, start: true, adopt: false });
    expect(new TakeController().decide(recording(2), facts({ recording: true, runTake: 1, ready: false }))).toEqual({ stop: true, start: false, adopt: false });
  });

  it("call-only devices, waiting, removed, left participants and an ended session ignore takes entirely", () => {
    const controller = new TakeController();
    for (const blocked of [{ mode: "callOnly" }, { status: "waiting" }, { status: "removed" }, { status: "left" }, { ended: true }] as Partial<TakeFacts>[]) {
      expect(controller.decide(recording(1), facts(blocked))).toEqual(NOTHING);
      expect(controller.decide(idle(1), facts({ ...blocked, recording: true, runTake: 1 }))).toEqual(NOTHING);
    }
    expect(controller.hasAttempted(1)).toBe(false);
  });
});

describe("take notice", () => {
  const base = { mode: "recorded", status: "active", ended: false, ready: false, recording: false } as const;
  it("tells a not-ready participant since when the take runs and what is missing", () => {
    expect(takeNotice(recording(4, 123_000), base, ["mic"])).toEqual({ takeNumber: 4, sinceServerMs: 123_000, missing: ["mic"] });
  });
  it("tells a ready one who stopped by hand that only Start is left (nothing missing)", () => {
    expect(takeNotice(recording(4), { ...base, ready: true }, [])).toMatchObject({ missing: [] });
  });
  it("says nothing when idle, recording, call-only, not in the session or after the end", () => {
    expect(takeNotice(idle(4), base, [])).toBeNull();
    expect(takeNotice(recording(4), { ...base, recording: true }, [])).toBeNull();
    expect(takeNotice(recording(4), { ...base, mode: "callOnly" }, [])).toBeNull();
    expect(takeNotice(recording(4), { ...base, status: "removed" }, [])).toBeNull();
    expect(takeNotice(recording(4), { ...base, ended: true }, [])).toBeNull();
  });
});

describe("sameTake", () => {
  it("recognises a replay and tells a new state or a new take apart", () => {
    expect(sameTake(recording(1), recording(1))).toBe(true);
    expect(sameTake(recording(1), idle(1))).toBe(false);
    expect(sameTake(recording(1), recording(2))).toBe(false);
  });
});

describe("auto take", () => {
  const on: SessionSettings = { lobby: false, locked: false, autoTake: true, studio: null };
  const due = (over: { settings?: SessionSettings; take?: TakeView; seatsUsed?: number } = {}): boolean => autoTakeDue({ settings: on, take: idle(0), seatsUsed: 2, ...over });

  it("is due when the host wants it, no take ever ran and a second person has a seat", () => {
    expect(due()).toBe(true);
    expect(due({ seatsUsed: 3 })).toBe(true);
  });

  it("waits for the second person", () => {
    expect(due({ seatsUsed: 1 })).toBe(false);
  });

  it("is off when the host turned it off", () => {
    expect(due({ settings: { ...on, autoTake: false } })).toBe(false);
  });

  it("never starts a second take: a running take or a stopped one means the host is in charge", () => {
    expect(due({ take: recording(1) })).toBe(false);
    expect(due({ take: idle(1) })).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import type { TakeView } from "../../src/shared/protocol.js";
import { accrueRecorded, initialRecorded, leaveWarning, NOT_RECORDING_RULE, SpeechBannerGuard, SpeechWatch, speechEligible, type LeaveFacts, type RecordedTotal } from "../../src/web/lib/not-recording.js";

const rule = NOT_RECORDING_RULE;
const LOUD = -20;
const QUIET = -55;

/** Feeds the guest of readings: ten a second for `seconds` seconds starting at `fromMs`; returns the time after them. */
function talk(guard: SpeechBannerGuard, fromMs: number, seconds: number, peakDb = LOUD, eligible = true): number {
  let at = fromMs;
  for (let i = 0; i < seconds * 10; i++) {
    guard.push(at, peakDb, eligible);
    at += 100;
  }
  return at;
}

describe("what counts as speech", () => {
  it("counts seconds with a reading at the speech level, once per second", () => {
    const watch = new SpeechWatch(rule);
    for (let at = 0; at < 5000; at += 100) watch.push(at, LOUD);
    expect(watch.count(5000)).toBe(5);
  });
  it("noise below the speech level is not speech", () => {
    const watch = new SpeechWatch(rule);
    for (let at = 0; at < 30_000; at += 100) watch.push(at, QUIET);
    expect(watch.count(30_000)).toBe(0);
  });
  it("forgets seconds that left the window", () => {
    const watch = new SpeechWatch(rule);
    for (let at = 0; at < 10_000; at += 100) watch.push(at, LOUD);
    expect(watch.count((rule.windowSeconds + 5) * 1000)).toBeLessThan(10);
    expect(watch.count((rule.windowSeconds + 11) * 1000)).toBe(0);
  });
});

describe("the banner", () => {
  it("stays down under the threshold", () => {
    const guard = new SpeechBannerGuard(rule);
    talk(guard, 0, rule.speechSeconds - 2);
    expect(guard.shown).toBe(false);
  });
  it("comes up once the host has spoken for the threshold", () => {
    const guard = new SpeechBannerGuard(rule);
    talk(guard, 0, rule.speechSeconds + 1);
    expect(guard.shown).toBe(true);
  });
  it("silence for a long time never shows it", () => {
    const guard = new SpeechBannerGuard(rule);
    talk(guard, 0, 3600, QUIET);
    expect(guard.shown).toBe(false);
  });
  it("short bursts spread over more than the window never add up", () => {
    const guard = new SpeechBannerGuard(rule);
    let at = 0;
    for (let burst = 0; burst < 40; burst++) {
      at = talk(guard, at, 3);
      at = talk(guard, at, rule.windowSeconds, QUIET);
    }
    expect(guard.shown).toBe(false);
  });
  it("is not counted while the host is not eligible, and the count starts again afterwards", () => {
    const guard = new SpeechBannerGuard(rule);
    let at = talk(guard, 0, rule.speechSeconds - 5);
    at = talk(guard, at, 5, LOUD, false);
    talk(guard, at, 10);
    expect(guard.shown).toBe(false);
  });
  it("is dismissed, stays away for the pause, then comes back once", () => {
    const guard = new SpeechBannerGuard(rule);
    let at = talk(guard, 0, rule.speechSeconds + 1);
    expect(guard.shown).toBe(true);
    guard.dismiss(at);
    expect(guard.shown).toBe(false);
    // speaking during the pause does not bring it back
    at = talk(guard, at, 120);
    expect(guard.shown).toBe(false);
    // after the pause the speech is counted from zero
    at = at + rule.returnAfterMs;
    at = talk(guard, at, rule.speechSeconds - 5);
    expect(guard.shown).toBe(false);
    at = talk(guard, at, 10);
    expect(guard.shown).toBe(true);
    // a second dismissal is final until a take starts
    guard.dismiss(at);
    talk(guard, at + rule.returnAfterMs, 600);
    expect(guard.shown).toBe(false);
  });
  it("a take starting takes it down and the next gap between takes starts afresh", () => {
    const guard = new SpeechBannerGuard(rule);
    const at = talk(guard, 0, rule.speechSeconds + 1);
    expect(guard.shown).toBe(true);
    guard.reset();
    expect(guard.shown).toBe(false);
    talk(guard, at, rule.speechSeconds + 1);
    expect(guard.shown).toBe(true);
  });
  it("goes away when the host stops being eligible (a take started elsewhere)", () => {
    const guard = new SpeechBannerGuard(rule);
    const at = talk(guard, 0, rule.speechSeconds + 1);
    expect(guard.push(at, LOUD, false)).toBe(true);
    expect(guard.shown).toBe(false);
  });
  it("reports a change only once", () => {
    const guard = new SpeechBannerGuard(rule);
    const changes: boolean[] = [];
    for (let at = 0; at < (rule.speechSeconds + 5) * 1000; at += 100) changes.push(guard.push(at, LOUD, true));
    expect(changes.filter(Boolean)).toHaveLength(1);
  });
});

describe("who the escalation is for", () => {
  const base = { viewerIsHost: true, recordedDevice: true, active: true, ended: false, running: false, ready: true };
  it("a ready host on a recording device with no take", () => expect(speechEligible(base)).toBe(true));
  it.each([
    ["a guest", { viewerIsHost: false }],
    ["a call-only host", { recordedDevice: false }],
    ["a host who is not ready", { ready: false }],
    ["a take runs", { running: true }],
    ["the session ended", { ended: true }],
    ["no seat", { active: false }],
  ])("not %s", (_name, patch) => expect(speechEligible({ ...base, ...patch })).toBe(false));
});

describe("how much was recorded", () => {
  const idle = (number: number, endedAtServerMs: number | null = number ? 1 : null): TakeView => ({ number, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs });
  const run = (number: number, startedAtServerMs: number): TakeView => ({ number, state: "recording", takeId: `t${number}`, startedAtServerMs, endedAtServerMs: null });

  it("a session opened fresh knows its total; one opened after takes does not", () => {
    expect(initialRecorded(idle(0)).known).toBe(true);
    expect(initialRecorded(run(1, 5)).known).toBe(true);
    expect(initialRecorded(idle(2)).known).toBe(false);
    expect(initialRecorded(run(2, 5)).known).toBe(false);
  });
  it("adds the length of a take that ended", () => {
    let total: RecordedTotal = initialRecorded(idle(0));
    total = accrueRecorded(total, idle(0), run(1, 1000));
    total = accrueRecorded(total, run(1, 1000), idle(1, 4000));
    total = accrueRecorded(total, idle(1, 4000), run(2, 9000));
    total = accrueRecorded(total, run(2, 9000), idle(2, 11_000));
    expect(total).toEqual({ ms: 5000, known: true });
  });
  it("gives up on a take it cannot measure", () => {
    expect(accrueRecorded({ ms: 0, known: true }, run(1, 1000), idle(1, null)).known).toBe(false);
    expect(accrueRecorded({ ms: 0, known: true }, idle(0), run(3, 1000)).known).toBe(false);
  });
});

describe("the leave warning", () => {
  const facts = (patch: Partial<LeaveFacts> = {}): LeaveFacts => ({
    viewerIsHost: true,
    recordedDevice: true,
    active: true,
    ended: false,
    recorded: { ms: 0, known: true },
    runningMs: 0,
    readyMs: 10 * 60 * 1000,
    ...patch,
  });
  it("no take at all: nothing was recorded", () => expect(leaveWarning(facts())).toEqual({ kind: "nothing" }));
  it("a few seconds: says how many", () => {
    expect(leaveWarning(facts({ recorded: { ms: 4200, known: true } }))).toEqual({ kind: "short", seconds: 4 });
    expect(leaveWarning(facts({ runningMs: 3500 }))).toEqual({ kind: "short", seconds: 3 });
  });
  it("only seconds means under 60 seconds: 59 s warns, 60 s does not", () => {
    expect(rule.fewSecondsBelow).toBe(60);
    expect(leaveWarning(facts({ recorded: { ms: 59_900, known: true } }))).toEqual({ kind: "short", seconds: 59 });
    expect(leaveWarning(facts({ runningMs: 30_000 }))).toEqual({ kind: "short", seconds: 30 });
  });
  it("a real take: no warning", () => {
    expect(leaveWarning(facts({ recorded: { ms: rule.fewSecondsBelow * 1000, known: true } }))).toBeNull();
    expect(leaveWarning(facts({ runningMs: 60_000 }))).toBeNull();
  });
  it("a guest: no warning", () => expect(leaveWarning(facts({ viewerIsHost: false }))).toBeNull());
  it("a call-only host: no warning", () => expect(leaveWarning(facts({ recordedDevice: false }))).toBeNull());
  it("a host who opened the session and was never ready: no warning", () => {
    expect(leaveWarning(facts({ readyMs: 0 }))).toBeNull();
    expect(leaveWarning(facts({ readyMs: rule.readyAtLeastMs - 1 }))).toBeNull();
    expect(leaveWarning(facts({ readyMs: rule.readyAtLeastMs }))).toEqual({ kind: "nothing" });
  });
  it("a page that cannot tell what was recorded before: no warning", () => expect(leaveWarning(facts({ recorded: { ms: 0, known: false } }))).toBeNull());
  it("after the session ended: no warning", () => expect(leaveWarning(facts({ ended: true }))).toBeNull());
});

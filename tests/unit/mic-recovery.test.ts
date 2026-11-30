import { describe, expect, it } from "vitest";
import type { RosterEntry } from "../../src/shared/protocol.js";
import { MAX_ATTEMPTS, MuteGrace, MUTE_GRACE_MS, reacquireMic, RetryBudget, RETRY_DELAYS_MS, STABLE_SEGMENT_MS, type AttemptReport, type ReacquireDeps } from "../../src/web/lib/mic-recovery.js";
import { MIC_ALERT_GRACE_MS, MicWatch } from "../../src/web/lib/mic-watch.js";

const failure = (name: string): Error => Object.assign(new Error(name), { name });

/** Deps whose `acquire` plays a script: an error rejects that open, `null` lets it through. */
function deps(script: (Error | null)[], plugged: string[], overrides: Partial<ReacquireDeps> = {}) {
  const opened: (string | undefined)[] = [];
  const reports: AttemptReport[] = [];
  const sleeps: number[] = [];
  const value: ReacquireDeps = {
    acquire: async (deviceId) => {
      opened.push(deviceId);
      const next = script.shift();
      if (next) throw next;
      if (deviceId !== undefined && !plugged.includes(deviceId)) throw failure("NotFoundError");
    },
    micIds: async () => plugged,
    sleep: async (ms) => void sleeps.push(ms),
    wanted: () => true,
    report: (attempt) => void reports.push(attempt),
    ...overrides,
  };
  return { value, opened, reports, sleeps };
}

describe("opening a lost microphone again", () => {
  it("uses the same device when it is still plugged in", async () => {
    const run = deps([], ["usb", "built-in"]);
    const result = await reacquireMic(run.value, { preferredId: "usb", budget: 3, firstAttempt: 1 });
    expect(result).toEqual({ outcome: "ok", device: "same" });
    expect(run.opened).toEqual(["usb"]);
    expect(run.reports).toEqual([{ attempt: 1, device: "same", result: "ok" }]);
  });

  it("falls back to the default microphone when the device is gone", async () => {
    const run = deps([], ["built-in"]);
    const result = await reacquireMic(run.value, { preferredId: "usb", budget: 3, firstAttempt: 1 });
    expect(result).toEqual({ outcome: "ok", device: "default" });
    expect(run.opened).toEqual([undefined]);
  });

  it("falls back to the default when the device vanishes between the check and the open", async () => {
    const run = deps([failure("NotFoundError")], ["usb"]);
    const result = await reacquireMic(run.value, { preferredId: "usb", budget: 3, firstAttempt: 1 });
    expect(result).toEqual({ outcome: "ok", device: "default" });
    expect(run.opened).toEqual(["usb", undefined]);
  });

  it("retries after the pauses of the policy and reports every failed attempt", async () => {
    const run = deps([failure("NotReadableError"), failure("NotReadableError"), null], ["usb"]);
    const result = await reacquireMic(run.value, { preferredId: "usb", budget: MAX_ATTEMPTS, firstAttempt: 1 });
    expect(result.outcome).toBe("ok");
    expect(run.sleeps).toEqual([RETRY_DELAYS_MS[0], RETRY_DELAYS_MS[1], RETRY_DELAYS_MS[2]]);
    expect(run.reports.map((report) => [report.attempt, report.result, report.error])).toEqual([
      [1, "failed", "NotReadableError"],
      [2, "failed", "NotReadableError"],
      [3, "ok", undefined],
    ]);
  });

  it("gives up after the budget, marking the last attempt", async () => {
    const run = deps([failure("NotReadableError"), failure("NotReadableError"), failure("NotReadableError")], ["usb"]);
    const result = await reacquireMic(run.value, { preferredId: "usb", budget: MAX_ATTEMPTS, firstAttempt: 1 });
    expect(result).toEqual({ outcome: "gaveUp" });
    expect(run.reports.map((report) => report.result)).toEqual(["failed", "failed", "gaveUp"]);
  });

  it("stops at once when the permission is revoked: no later attempt can succeed", async () => {
    const run = deps([failure("NotAllowedError")], ["usb"]);
    const result = await reacquireMic(run.value, { preferredId: "usb", budget: MAX_ATTEMPTS, firstAttempt: 1 });
    expect(result).toEqual({ outcome: "gaveUp" });
    expect(run.opened).toHaveLength(1);
    expect(run.reports).toEqual([{ attempt: 1, device: "same", result: "gaveUp", error: "NotAllowedError" }]);
  });

  it("does not open anything once the take is over while it waits", async () => {
    let wanted = true;
    const run = deps([], ["usb"], { sleep: async () => void (wanted = false), wanted: () => wanted });
    expect(await reacquireMic(run.value, { preferredId: "usb", budget: 3, firstAttempt: 1 })).toEqual({ outcome: "aborted" });
    expect(run.opened).toHaveLength(0);
  });

  it("tries only the microphone the participant picked, at once", async () => {
    const run = deps([], ["usb", "headset"]);
    const result = await reacquireMic(run.value, { preferredId: "usb", chosenId: "headset", budget: 1, firstAttempt: 2 });
    expect(result).toEqual({ outcome: "ok", device: "chosen" });
    expect(run.sleeps).toEqual([]);
    expect(run.reports).toEqual([{ attempt: 2, device: "chosen", result: "ok" }]);
  });
});

describe("the attempts of a run of losses", () => {
  it("are spent over losses that follow each other, and given back after a segment that lasted", () => {
    const budget = new RetryBudget();
    expect(budget.remaining(0)).toBe(MAX_ATTEMPTS);
    budget.spend(2);
    budget.segmentStarted(1_000);
    expect(budget.remaining(1_000 + STABLE_SEGMENT_MS - 1)).toBe(MAX_ATTEMPTS - 2); // a flapping device keeps what it spent
    expect(budget.remaining(1_000 + STABLE_SEGMENT_MS)).toBe(MAX_ATTEMPTS); // a segment that recorded for a while earns a fresh set
  });

  it("never go below zero", () => {
    const budget = new RetryBudget();
    budget.spend(MAX_ATTEMPTS + 2);
    expect(budget.remaining(0)).toBe(0);
  });
});

describe("a microphone muted by the system", () => {
  function grace() {
    const timers = new Map<number, { fn: () => void; at: number }>();
    let now = 0;
    let next = 1;
    const lost: number[] = [];
    const watch = new MuteGrace(
      { set: (fn, ms) => (timers.set(next, { fn, at: now + ms }), next++), clear: (handle) => void timers.delete(handle as number) },
      () => lost.push(now),
    );
    const advance = (ms: number): void => {
      now += ms;
      for (const [key, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(key);
          timer.fn();
        }
      }
    };
    return { watch, advance, lost };
  }

  it("is lost only after the grace period, once", () => {
    const { watch, advance, lost } = grace();
    watch.mute();
    watch.mute(); // a repeated event does not restart the clock
    advance(MUTE_GRACE_MS - 1);
    expect(lost).toEqual([]);
    advance(1);
    expect(lost).toHaveLength(1);
    advance(MUTE_GRACE_MS * 2);
    expect(lost).toHaveLength(1);
  });

  it("is not lost when it comes back in time", () => {
    const { watch, advance, lost } = grace();
    watch.mute();
    advance(MUTE_GRACE_MS - 1);
    watch.unmute();
    advance(MUTE_GRACE_MS * 2);
    expect(lost).toEqual([]);
  });
});

describe("what the host is told about microphones that are not recorded", () => {
  const entry = (patch: Partial<RosterEntry> & { participantId: string }): RosterEntry => ({
    name: patch.participantId,
    host: false,
    online: true,
    status: "active",
    state: "recording",
    kinds: ["audio", "camera"],
    ...patch,
  });
  const alerts = (watch: MicWatch, roster: RosterEntry[], running: boolean, nowMs: number) => watch.update(roster, running, nowMs).map((alert) => [alert.participantId, alert.reason]);

  it("names a participant at once when their client reports the microphone is being brought back or is lost, and clears when it records again", () => {
    const watch = new MicWatch();
    const guest = entry({ participantId: "guest", kinds: ["camera"], micState: "retrying" });
    expect(alerts(watch, [entry({ participantId: "host" }), guest], true, 0)).toEqual([["guest", "retrying"]]);
    expect(alerts(watch, [entry({ participantId: "host" }), { ...guest, micState: "failed" }], true, 1000)).toEqual([["guest", "failed"]]);
    expect(alerts(watch, [entry({ participantId: "host" }), entry({ participantId: "guest" })], true, 2000)).toEqual([]);
  });

  it("names somebody who records no audio only after the grace period, which is the first seconds of every take", () => {
    const watch = new MicWatch();
    const roster = [entry({ participantId: "host" }), entry({ participantId: "guest", state: "ready", kinds: [] })];
    expect(alerts(watch, roster, true, 0)).toEqual([]);
    expect(alerts(watch, roster, true, MIC_ALERT_GRACE_MS - 1)).toEqual([]);
    expect(alerts(watch, roster, true, MIC_ALERT_GRACE_MS)).toEqual([["guest", "ready"]]);
    expect(watch.update(roster, true, MIC_ALERT_GRACE_MS)[0]?.sinceMs).toBe(0); // since the first time the host saw it, not since it was named
    // the take ends: the clock starts over for the next one
    expect(alerts(watch, roster, false, MIC_ALERT_GRACE_MS + 1)).toEqual([]);
    expect(alerts(watch, roster, true, MIC_ALERT_GRACE_MS + 2)).toEqual([]);
  });

  it("says nothing about a call-only device, somebody offline or in the lobby, or when no take runs", () => {
    const watch = new MicWatch();
    const roster = [
      entry({ participantId: "phone", state: "idle", kinds: [], callOnly: true }),
      entry({ participantId: "away", state: "ready", kinds: [], online: false }),
      entry({ participantId: "lobby", state: "idle", kinds: [], status: "waiting" }),
    ];
    expect(alerts(watch, roster, true, 0)).toEqual([]);
    expect(alerts(watch, roster, true, MIC_ALERT_GRACE_MS * 3)).toEqual([]);
    expect(alerts(watch, [entry({ participantId: "guest", state: "ready", kinds: [], micState: "failed" })], false, 0)).toEqual([]);
  });
});

describe("what the host is told a participant is doing instead of recording the microphone", () => {
  const base: RosterEntry = { participantId: "guest", name: "Guest", host: false, online: true, status: "active", state: "idle", kinds: [] };
  const reason = (entry: Partial<RosterEntry>) => {
    const watch = new MicWatch();
    watch.update([{ ...base, ...entry }], true, 0);
    return watch.update([{ ...base, ...entry }], true, MIC_ALERT_GRACE_MS)[0]?.reason;
  };

  it("tells one who never started (waiting for the microphone) from one who stopped by hand and from one whose camera records alone", () => {
    expect(reason({ state: "idle" })).toBe("waiting");
    expect(reason({ state: "ready" })).toBe("ready");
    expect(reason({ state: "stopped" })).toBe("stopped");
    expect(reason({ state: "recording", kinds: ["camera"] })).toBe("cameraOnly");
  });
});

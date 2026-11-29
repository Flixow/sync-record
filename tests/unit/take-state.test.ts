import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/server/errors.js";
import type { SessionRecord } from "../../src/server/model.js";
import { closeTakeAtEnd, startTake, stopTake, takeView } from "../../src/server/take.js";

const fresh = (): Pick<SessionRecord, "takes" | "endedAtMs"> => ({ takes: [], endedAtMs: null });

function code(action: () => void): string {
  try {
    action();
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.code}`;
    throw error;
  }
  return "ok";
}

describe("take state machine", () => {
  it("starts idle with number 0", () => {
    expect(takeView(fresh())).toEqual({ number: 0, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: null });
  });

  it("idle -> recording(1) -> idle -> recording(2), each with its own times", () => {
    const record = fresh();
    startTake(record, 1000);
    expect(takeView(record)).toEqual({ number: 1, state: "recording", takeId: "take-1", startedAtServerMs: 1000, endedAtServerMs: null });
    stopTake(record, 5000);
    expect(takeView(record)).toEqual({ number: 1, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: 5000 });
    startTake(record, 9000);
    expect(takeView(record)).toMatchObject({ number: 2, state: "recording", takeId: "take-2", startedAtServerMs: 9000, endedAtServerMs: 5000 });
    expect(record.takes).toEqual([
      { number: 1, startedAtMs: 1000, endedAtMs: 5000 },
      { number: 2, startedAtMs: 9000, endedAtMs: null },
    ]);
  });

  it("refuses a double start and a double stop without changing anything", () => {
    const record = fresh();
    expect(code(() => stopTake(record, 1))).toBe("409 no_take");
    startTake(record, 10);
    expect(code(() => startTake(record, 20))).toBe("409 take_running");
    expect(record.takes).toEqual([{ number: 1, startedAtMs: 10, endedAtMs: null }]);
    stopTake(record, 30);
    expect(code(() => stopTake(record, 40))).toBe("409 no_take");
    expect(record.takes[0]?.endedAtMs).toBe(30);
  });

  it("refuses everything after the session ended, a stop included, even when the end closed the take", () => {
    const record = fresh();
    startTake(record, 10);
    record.endedAtMs = 50;
    expect(closeTakeAtEnd(record, 50)).toBe(true);
    expect(record.takes[0]?.endedAtMs).toBe(50);
    expect(code(() => stopTake(record, 60))).toBe("409 session_ended");
    expect(code(() => startTake(record, 60))).toBe("409 session_ended");
    expect(record.takes).toHaveLength(1);
  });

  it("closing at the end is a no-op when no take runs", () => {
    const record = fresh();
    expect(closeTakeAtEnd(record, 5)).toBe(false);
    startTake(record, 1);
    stopTake(record, 2);
    expect(closeTakeAtEnd(record, 5)).toBe(false);
    expect(record.takes[0]?.endedAtMs).toBe(2);
  });
});

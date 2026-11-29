import type { TakeView } from "../shared/protocol.js";
import { HttpError } from "./errors.js";
import type { SessionRecord, TakeRecord } from "./model.js";

/** Whether a take is running now (the last one has not ended). */
export function runningTake(record: Pick<SessionRecord, "takes">): TakeRecord | null {
  const last = record.takes.at(-1);
  return last !== undefined && last.endedAtMs === null ? last : null;
}

export function takeView(record: Pick<SessionRecord, "takes">): TakeView {
  const running = runningTake(record);
  const lastEnded = [...record.takes].reverse().find((take) => take.endedAtMs !== null);
  return {
    number: record.takes.at(-1)?.number ?? 0,
    state: running ? "recording" : "idle",
    takeId: running ? `take-${running.number}` : null,
    startedAtServerMs: running ? running.startedAtMs : null,
    endedAtServerMs: lastEnded?.endedAtMs ?? null,
  };
}

/**
 * idle --start--> recording(n) --stop--> idle. Takes are numbered from 1 in the order they start.
 * After the session ended nothing changes (`session_ended`, also for a stop: the end already closed the take).
 */
export function startTake(record: Pick<SessionRecord, "takes" | "endedAtMs">, at: number): void {
  if (record.endedAtMs !== null) throw new HttpError(409, "session_ended");
  if (runningTake(record) !== null) throw new HttpError(409, "take_running");
  record.takes.push({ number: record.takes.length + 1, startedAtMs: at, endedAtMs: null });
}

export function stopTake(record: Pick<SessionRecord, "takes" | "endedAtMs">, at: number): void {
  if (record.endedAtMs !== null) throw new HttpError(409, "session_ended");
  const running = runningTake(record);
  if (running === null) throw new HttpError(409, "no_take");
  running.endedAtMs = at;
}

/** The session ended: a running take ends with it, at the instant of the end. Returns true when one was running. */
export function closeTakeAtEnd(record: Pick<SessionRecord, "takes">, at: number): boolean {
  const running = runningTake(record);
  if (running === null) return false;
  running.endedAtMs = at;
  return true;
}

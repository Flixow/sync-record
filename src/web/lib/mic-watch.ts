// What the host is told while a take runs and somebody's microphone is not being recorded (S-0866). Pure: the room feeds it the roster and
// the clock. A participant whose client reports that it is bringing the microphone back, or has given up, is named at once; one who is
// simply not recording audio (never started, or the report has not arrived) is named after a grace period, because the first seconds of
// every take look like that for everybody.

import type { MicState, RosterEntry } from "../../shared/protocol.js";

/** How long (ms) a participant may be absent from the recording of a take before the host is told. A client takes a few seconds to open its recorders. */
export const MIC_ALERT_GRACE_MS = 8_000;

export interface MicAlert {
  participantId: string;
  name: string;
  /**
   * What is wrong, from what the participant's client says (`retrying`: reconnecting the microphone; `failed`: could not, they have to act)
   * or, when it says nothing, from its state in the roster: `waiting` (not ready: the microphone is not open, usually waiting for the
   * permission), `ready` (could record, has not started), `stopped` (stopped recording by hand or the recording ended), `cameraOnly` (the camera
   * records, the microphone does not).
   */
  reason: AlertReason;
  /** Client clock instant the host first saw this participant not recording in this take. */
  sinceMs: number;
}

export type AlertReason = MicState | "waiting" | "ready" | "stopped" | "cameraOnly";

/** What a participant is doing, from the roster entry of somebody who records no microphone. */
function reasonOf(entry: RosterEntry): AlertReason {
  if (entry.micState) return entry.micState;
  if (entry.state === "ready") return "ready";
  if (entry.state === "stopped") return "stopped";
  if (entry.state === "recording") return "cameraOnly";
  return "waiting";
}

export class MicWatch {
  /** When each participant was first seen without a microphone recording in this take. */
  private readonly since = new Map<string, number>();

  /**
   * The alerts at `nowMs`. Only people who hold a seat on a device that records count (a call-only device never records), and only while a
   * take runs; somebody who is offline is not named (what they record locally is unknown, the roster shows them as offline).
   */
  update(roster: readonly RosterEntry[], takeRunning: boolean, nowMs: number): MicAlert[] {
    const alerts: MicAlert[] = [];
    const seen = new Set<string>();
    for (const entry of roster) {
      if (!takeRunning || entry.status !== "active" || entry.callOnly === true || !entry.online) continue;
      if (entry.state === "recording" && entry.kinds.includes("audio")) continue;
      seen.add(entry.participantId);
      const first = this.since.get(entry.participantId) ?? nowMs;
      this.since.set(entry.participantId, first);
      if (entry.micState || nowMs - first >= MIC_ALERT_GRACE_MS) alerts.push({ participantId: entry.participantId, name: entry.name, reason: reasonOf(entry), sinceMs: first });
    }
    for (const id of [...this.since.keys()]) if (!seen.has(id)) this.since.delete(id);
    return alerts;
  }
}

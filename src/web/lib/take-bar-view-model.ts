// What the take bar says and offers (ADR 0001, D5). Pure: the view passes facts, this decides texts (as keys) and which buttons exist.

import type { RosterEntry, TakeView, TrackKind } from "../../shared/protocol.js";

/**
 * A take left running this long gets a visible warning for the host: while a take runs the post-production CPU guard holds the
 * heavy jobs (ADR D11), so a forgotten take silently blocks the whole pipeline.
 */
export const LONG_TAKE_MS = 2 * 60 * 60 * 1000;

/**
 * `ready`: finished the setup, will record by itself. `notReady`: has not finished it (microphone, consent or headphones: the
 * collector does not know which). `recording`: records now. `lost`: was recording and the connection dropped (the recording
 * itself goes on locally). `offline`: not connected. `callOnly`: this device only takes part in the conversation.
 */
export type Readiness = "ready" | "notReady" | "recording" | "lost" | "offline" | "callOnly";

export function readinessOf(entry: Pick<RosterEntry, "online" | "state" | "callOnly">): Readiness {
  if (entry.callOnly === true) return "callOnly";
  if (entry.state === "recording") return entry.online ? "recording" : "lost";
  if (!entry.online) return "offline";
  return entry.state === "ready" ? "ready" : "notReady";
}

export interface ReadinessRow {
  participantId: string;
  name: string;
  host: boolean;
  readiness: Readiness;
  kinds: TrackKind[];
}

/** One row per person who holds a seat; people in the lobby are not part of a take. */
export function readinessRows(roster: readonly RosterEntry[]): ReadinessRow[] {
  return roster
    .filter((entry) => entry.status === "active")
    .map((entry) => ({ participantId: entry.participantId, name: entry.name, host: entry.host, readiness: readinessOf(entry), kinds: entry.kinds }));
}

export type ReadinessSummary = Record<Readiness, number>;

export function summarize(rows: readonly ReadinessRow[]): ReadinessSummary {
  const summary: ReadinessSummary = { ready: 0, notReady: 0, recording: 0, lost: 0, offline: 0, callOnly: 0 };
  for (const row of rows) summary[row.readiness] += 1;
  return summary;
}

export interface TakeBarFacts {
  viewerIsHost: boolean;
  /** This device records (not a call-only device). */
  recordedDevice: boolean;
  /** The viewer holds a seat. */
  active: boolean;
  /** The session has ended. */
  ended: boolean;
  take: TakeView;
  roster: readonly RosterEntry[];
  /** The collector's clock now. */
  nowServerMs: number;
  /** This participant's own recorders run. */
  recording: boolean;
  /** What is still missing before this participant can record (their own setup); only read while a take runs and they do not record. */
  missingToStart: readonly string[];
}

/** What the viewer is told about themselves. */
export type OwnLine =
  | { kind: "recordingSince" }
  /** A take runs and this participant does not record: the banner with what is missing (empty list: only Start is left). */
  | { kind: "banner"; missing: string[] }
  | { kind: "waitingForHost" }
  | { kind: "none" };

export interface TakeBarModel {
  visible: boolean;
  running: boolean;
  /** Takes that ended so far. */
  takesDone: number;
  /** The number of the running take, else 0. */
  runningNumber: number;
  /** Milliseconds the running take has run; null while idle. */
  elapsedMs: number | null;
  /** The take runs longer than LONG_TAKE_MS (the host sees a warning). */
  longRunning: boolean;
  /** Host only; null for everybody else. */
  host: { canStart: boolean; canStop: boolean; hint: "nobodyReady" | "someNotReady" | null } | null;
  own: OwnLine;
  rows: ReadinessRow[];
  summary: ReadinessSummary;
}

export function takeBarModel(facts: TakeBarFacts): TakeBarModel {
  const rows = readinessRows(facts.roster);
  const summary = summarize(rows);
  const running = facts.take.state === "recording";
  const elapsedMs = running && facts.take.startedAtServerMs !== null ? Math.max(0, facts.nowServerMs - facts.take.startedAtServerMs) : null;
  // A call-only device has no take UI at all (ADR D7); nobody sees a take bar once the session is over or when they hold no seat.
  const visible = facts.recordedDevice && facts.active && !facts.ended;
  const takesDone = running ? Math.max(0, facts.take.number - 1) : facts.take.number;

  let host: TakeBarModel["host"] = null;
  if (facts.viewerIsHost) {
    const waiting = summary.notReady + summary.offline;
    host = {
      canStart: visible && !running,
      canStop: visible && running,
      // Nobody recording yet: starting is allowed (people can join a running take), the host is just told what to expect.
      hint: running ? null : summary.ready === 0 ? "nobodyReady" : waiting > 0 ? "someNotReady" : null,
    };
  }

  let own: OwnLine = { kind: "none" };
  if (visible) {
    if (running) own = facts.recording ? { kind: "recordingSince" } : { kind: "banner", missing: [...facts.missingToStart] };
    else if (!facts.viewerIsHost) own = { kind: "waitingForHost" };
  }

  return {
    visible,
    running,
    takesDone,
    runningNumber: running ? facts.take.number : 0,
    elapsedMs,
    longRunning: elapsedMs !== null && elapsedMs >= LONG_TAKE_MS,
    host,
    own,
    rows,
    summary,
  };
}

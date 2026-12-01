// What the take bar says and offers (ADR 0001, D5). Pure: the view passes facts, this decides texts (as keys) and which buttons exist.

import type { RosterEntry, TakeView, TrackKind } from "../../shared/protocol.js";
import { showNotRecordingChip } from "./not-recording.js";

/**
 * A take left running this long gets a visible warning for the host: while a take runs the post-production CPU guard holds the
 * heavy jobs (ADR D11), so a forgotten take silently blocks the whole pipeline.
 */
export const LONG_TAKE_MS = 2 * 60 * 60 * 1000;

/** The dot of a readiness, in every list that shows one (the take bar and the people panel use the same). */
export function readinessDot(readiness: Readiness): "dot-rec" | "dot-on" | "dot-off" {
  return readiness === "recording" ? "dot-rec" : readiness === "ready" ? "dot-on" : "dot-off";
}

/**
 * `ready`: finished the setup, will record by itself. `notReady`: has not finished it (the microphone is not open yet). `recording`: records now. `lost`: was recording and the connection dropped (the recording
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
  /** The viewer's participant id (the host's own row is never a call-only hint about somebody else). */
  viewerId: string;
  /** This device records (not a call-only device). A call-only device has no take of its own, but its host still runs the takes. */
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
  /** The host has spoken without a take long enough for the banner (see `SpeechBannerGuard`); only the host's device is asked. */
  speechBanner: boolean;
}

/** What the viewer is told about themselves. */
export type OwnLine =
  | { kind: "recording" }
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
  /**
   * Host only; null for everybody else. `callOnly` names the people in the room whose device cannot record: a take will not have
   * their voice, and the host is told before starting (and while it runs, in case somebody joined from such a device).
   */
  host: { canStart: boolean; canStop: boolean; hint: "nobodyReady" | "someNotReady" | null; callOnly: string[] } | null;
  own: OwnLine;
  /**
   * Host only, while no take runs on a device that records: `chip` is the steady "nothing is being recorded" chip, `banner` the
   * "you are speaking and nothing is recorded" banner. Both false for everybody else (a guest never sees either).
   */
  notRecording: { chip: boolean; banner: boolean };
  rows: ReadinessRow[];
  summary: ReadinessSummary;
}

export function takeBarModel(facts: TakeBarFacts): TakeBarModel {
  const rows = readinessRows(facts.roster);
  const summary = summarize(rows);
  const running = facts.take.state === "recording";
  const elapsedMs = running && facts.take.startedAtServerMs !== null ? Math.max(0, facts.nowServerMs - facts.take.startedAtServerMs) : null;
  // A guest on a call-only device has no take UI (ADR D7); the host on one still runs the takes. Nobody sees a take bar once the
  // session is over or when they hold no seat.
  const visible = (facts.recordedDevice || facts.viewerIsHost) && facts.active && !facts.ended;
  const takesDone = running ? Math.max(0, facts.take.number - 1) : facts.take.number;

  let host: TakeBarModel["host"] = null;
  if (facts.viewerIsHost) {
    const waiting = summary.notReady + summary.offline;
    host = {
      canStart: visible && !running,
      canStop: visible && running,
      // Nobody recording yet: starting is allowed (people can join a running take), the host is just told what to expect.
      hint: running ? null : summary.ready === 0 ? "nobodyReady" : waiting > 0 ? "someNotReady" : null,
      callOnly: rows.filter((row) => row.readiness === "callOnly" && row.participantId !== facts.viewerId).map((row) => row.name),
    };
  }

  let own: OwnLine = { kind: "none" };
  if (visible && facts.recordedDevice) {
    if (running) own = facts.recording ? { kind: "recording" } : { kind: "banner", missing: [...facts.missingToStart] };
    else if (!facts.viewerIsHost) own = { kind: "waitingForHost" };
  }

  const chip = visible && showNotRecordingChip({ viewerIsHost: facts.viewerIsHost, recordedDevice: facts.recordedDevice, active: facts.active, ended: facts.ended, running });

  return {
    visible,
    running,
    takesDone,
    runningNumber: running ? facts.take.number : 0,
    elapsedMs,
    longRunning: elapsedMs !== null && elapsedMs >= LONG_TAKE_MS,
    host,
    own,
    notRecording: { chip, banner: chip && facts.speechBanner },
    rows,
    summary,
  };
}

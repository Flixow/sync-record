import type { CaptureEvent, ClockSample, EndReason, MarkerRecord, ParticipantStatus, SessionSettings, StartReason, TrackKind } from "../shared/protocol.js";

export interface ParticipantRecord {
  id: string;
  name: string;
  host: boolean;
  /** See ParticipantStatus. Sessions written before the lobby existed have none: they are `active`. */
  status: ParticipantStatus;
  /** False for somebody who joined the lobby and never got a seat: leaving does not turn them into a person who may come back. Absent (true) in older sessions. */
  admitted?: boolean;
  /** When the host let the participant in from the lobby. */
  admittedAtMs?: number;
  joinedAtMs: number;
  /** When the participant left or was removed; null while they hold a seat or wait. */
  leftAtMs: number | null;
  userAgent: string | null;
  consent: { version: string; atMs: number } | null;
  /** Microphone losses and re-acquire attempts the client reported (see `CaptureEvent`); absent until the first one. */
  captureEvents?: CaptureEvent[];
}

export interface TakeRecord {
  number: number;
  startedAtMs: number;
  endedAtMs: number | null;
}

export interface TrackRecord {
  id: string;
  pid: string;
  kind: TrackKind;
  /** 1 for the first recording of this kind by this participant, then 2, 3 ... */
  segment: number;
  mime: string;
  settings: Record<string, number | string | boolean | null>;
  startCallClientMs: number;
  startClientMs: number;
  offsetMs: number;
  rttMs: number;
  clockSamples: ClockSample[];
  /** What made the recorder start; absent for a client that did not say. */
  startedBy?: StartReason;
  take?: number;
  declaredAtMs: number;
  finalized: null | {
    totalBytes: number;
    chunkCount: number;
    endClientMs: number | null;
    lastSampleClientMs?: number;
    endReason: EndReason;
    clockSamples: ClockSample[];
    markers: MarkerRecord[];
    atMs: number;
  };
  output: null | {
    status: "ok" | "failed";
    file: string;
    bytes: number;
    durationSec: number | null;
    error?: string;
  };
}

export interface SessionRecord {
  id: string;
  createdAtMs: number;
  endedAtMs: number | null;
  participants: ParticipantRecord[];
  tracks: TrackRecord[];
  usedClaims?: { jti: string; exp: number }[];
  settings: SessionSettings;
  /** Takes in the order they were started; at most the last one is running. */
  takes: TakeRecord[];
}

/** Fills the fields that sessions persisted by an older collector do not have. */
export function normalizeSession(raw: SessionRecord): SessionRecord {
  const record = raw as Partial<SessionRecord> & Pick<SessionRecord, "id" | "createdAtMs" | "endedAtMs" | "tracks">;
  const participants = (record.participants ?? []).map((participant) => ({
    ...participant,
    status: participant.status ?? ("active" as const),
    leftAtMs: participant.leftAtMs ?? null,
  }));
  return {
    ...record,
    participants,
    // A session that was recorded before auto take existed never starts a take by itself.
    settings: { lobby: false, locked: false, autoTake: false, ...record.settings },
    takes: record.takes ?? [],
  };
}

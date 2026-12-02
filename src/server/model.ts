import { isStudioId, type CaptureEvent, type ClockSample, type EndReason, type MarkerRecord, type ParticipantStatus, type SessionSettings, type StartReason, type StudioTrackInfo, type TrackKind } from "../shared/protocol.js";
import { chooseStudioSeat } from "./seats.js";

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
  /** The studio seat (0 to 4): given when the participant becomes active (lowest free one, or the one they had) and changed by their own pick. Kept after they leave, so a return prefers it. Absent in sessions saved before the studio existed. */
  seat?: number;
  /** Generation of the participant's tokens: bumping it revokes every token issued before. Absent = 0. */
  tokenGen?: number;
  /** Start of the bounded token lifetime (first issue, or the last revocation or claim). Absent in older sessions: set at the next token issue. */
  tokenSinceMs?: number;
}

export interface InviteRecord {
  id: string;
  createdAtMs: number;
  /** Absolute end of the invite: renewing the link never moves it. */
  expiresAtMs: number;
  maxUses: number;
  uses: number;
  revoked: boolean;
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
  /** Studio tracks only: the studio and seat of the picture. */
  studio?: StudioTrackInfo;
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
  /** Server-side invites: the invite token names one by id. At most the last one is live. Absent in sessions saved before invites were stored. */
  invites?: InviteRecord[];
  settings: SessionSettings;
  /** Takes in the order they were started; at most the last one is running. */
  takes: TakeRecord[];
}

/** Fills the fields that sessions persisted by an older collector do not have. */
export function normalizeSession(raw: SessionRecord): SessionRecord {
  const record = raw as Partial<SessionRecord> & Pick<SessionRecord, "id" | "createdAtMs" | "endedAtMs" | "tracks">;
  const participants: ParticipantRecord[] = (record.participants ?? []).map((participant) => ({
    ...participant,
    status: participant.status ?? ("active" as const),
    leftAtMs: participant.leftAtMs ?? null,
  }));
  // Sessions saved before the studio existed: the people who hold a seat get studio seats in join order.
  const taken: number[] = [];
  for (const participant of participants) {
    if (participant.status !== "active") continue;
    const seat = chooseStudioSeat(taken, participant.seat);
    if (seat === null) continue;
    participant.seat = seat;
    taken.push(seat);
  }
  return {
    ...record,
    participants,
    // A session that was recorded before auto take existed never starts a take by itself; one from before the studio has none (an unknown stored id counts as none).
    settings: { lobby: false, locked: false, autoTake: false, ...record.settings, studio: isStudioId(record.settings?.studio) ? record.settings.studio : null },
    takes: record.takes ?? [],
  };
}

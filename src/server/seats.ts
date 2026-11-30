import { MAX_JOINS_PER_SESSION, MAX_PARTICIPANTS, MAX_WAITING, STUDIO_SEATS, isStudioSeat } from "../shared/protocol.js";
import type { SessionSettings } from "../shared/protocol.js";
import type { ParticipantRecord } from "./model.js";

/** An active, non-host participant with nothing recorded, no open event stream and this long since they were last seen is treated as having left when a seat is needed. */
export const ABANDON_MS = 5 * 60_000;

type Seated = Pick<ParticipantRecord, "status">;

/** Seats taken: participants that are `active`. */
export function seatsUsed(participants: readonly Seated[]): number {
  return participants.filter((participant) => participant.status === "active").length;
}

export function waitingCount(participants: readonly Seated[]): number {
  return participants.filter((participant) => participant.status === "waiting").length;
}

export interface PresenceFacts {
  hasTracks: boolean;
  online: boolean;
  lastSeenMs: number;
}

/** A participant who has tracks is never abandoned: their recordings are in this session, whether or not they are online. The host never abandons. */
export function isAbandoned(participant: Pick<ParticipantRecord, "status" | "host">, facts: PresenceFacts, now: number): boolean {
  if (participant.status !== "active" || participant.host) return false;
  if (facts.hasTracks || facts.online) return false;
  return now - facts.lastSeenMs >= ABANDON_MS;
}

export type JoinDecision = { status: "active" | "waiting" } | { refused: "session_locked" | "join_limit" | "lobby_full" | "session_full" };

/**
 * What a new join through the invite link becomes. `locked` first (it binds even the holders of a valid invite), then the
 * lifetime cap on joins, then the lobby (a waiting person holds no seat, so a full house does not stop them from waiting),
 * else a seat or `session_full`. Callers free abandoned seats before asking.
 */
export function decideJoin(participants: readonly Seated[], settings: Pick<SessionSettings, "lobby" | "locked">): JoinDecision {
  if (settings.locked) return { refused: "session_locked" };
  if (participants.length >= MAX_JOINS_PER_SESSION) return { refused: "join_limit" };
  if (settings.lobby) return waitingCount(participants) >= MAX_WAITING ? { refused: "lobby_full" } : { status: "waiting" };
  return seatsUsed(participants) >= MAX_PARTICIPANTS ? { refused: "session_full" } : { status: "active" };
}

export const hasFreeSeat = (participants: readonly Seated[]): boolean => seatsUsed(participants) < MAX_PARTICIPANTS;

// ---- studio seats -------------------------------------------------------------------------------------------------

/**
 * The studio seat (0 to `STUDIO_SEATS - 1`) a participant who becomes active gets: their `preferred` one when nobody else sits there
 * (a participant who came back to the seat they had), else the lowest free one, which is join order for people who never picked.
 * `takenByOthers` is the seats of the other active participants. Returns null only when every seat is taken, which cannot happen while
 * `MAX_PARTICIPANTS < STUDIO_SEATS`.
 */
export function chooseStudioSeat(takenByOthers: readonly number[], preferred?: number): number | null {
  if (preferred !== undefined && isStudioSeat(preferred) && !takenByOthers.includes(preferred)) return preferred;
  for (let seat = 0; seat < STUDIO_SEATS; seat++) if (!takenByOthers.includes(seat)) return seat;
  return null;
}

/** The seat the next person to be seated would get, for the pre-join picture (nobody has picked yet, so the lowest free one). */
export function nextStudioSeat(participants: readonly Pick<ParticipantRecord, "status" | "seat">[]): number {
  const taken = participants.flatMap((participant) => (participant.status === "active" && participant.seat !== undefined ? [participant.seat] : []));
  return chooseStudioSeat(taken) ?? 0;
}

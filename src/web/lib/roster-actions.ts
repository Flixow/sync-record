// Which moderation actions the host is offered, and what the seat counter says (ADR 0001, D3 and D6). Pure.
// The collector enforces the same rules (host_only, cannot_target_host, not_active, session_full); offering only what can work
// keeps the host from pressing buttons that are refused.

import type { RosterEntry } from "../../shared/protocol.js";

export type RosterAction = "mute" | "remove" | "admit" | "deny";

export interface RosterActionFacts {
  /** The person looking at the roster. */
  viewer: { participantId: string; host: boolean };
  target: Pick<RosterEntry, "participantId" | "host" | "status" | "online">;
  /** The collector has a conversation (LiveKit): without one there is nothing to mute. */
  callEnabled: boolean;
  seatsUsed: number;
  maxSeats: number;
}

export interface RosterActionSet {
  actions: RosterAction[];
  /** Admit is not offered because every seat is taken: the row says how to free one. */
  admitBlockedByFullRoom: boolean;
}

const NONE: RosterActionSet = { actions: [], admitBlockedByFullRoom: false };

export function rosterActions(facts: RosterActionFacts): RosterActionSet {
  const { viewer, target } = facts;
  if (!viewer.host) return NONE;
  // The host ends the session, they do not remove or mute themselves; nobody moderates the host.
  if (target.host || target.participantId === viewer.participantId) return NONE;

  if (target.status === "waiting") {
    const full = facts.seatsUsed >= facts.maxSeats;
    return { actions: full ? ["deny"] : ["admit", "deny"], admitBlockedByFullRoom: full };
  }
  if (target.status === "active") {
    const actions: RosterAction[] = [];
    if (facts.callEnabled && target.online) actions.push("mute");
    actions.push("remove");
    return { actions, admitBlockedByFullRoom: false };
  }
  return NONE;
}

/** "Mute everyone" is offered when there is somebody other than the host to mute in a conversation. */
export function canMuteAll(viewerIsHost: boolean, callEnabled: boolean, roster: readonly Pick<RosterEntry, "host" | "status" | "online">[]): boolean {
  return viewerIsHost && callEnabled && roster.some((entry) => !entry.host && entry.status === "active" && entry.online);
}

export interface SeatInfo {
  used: number;
  max: number;
  full: boolean;
  /** People wait for a seat that does not exist: the panel explains how to make room. */
  admissionBlocked: boolean;
}

export function seatInfo(used: number, max: number, waiting: number): SeatInfo {
  const full = used >= max;
  return { used, max, full, admissionBlocked: full && waiting > 0 };
}

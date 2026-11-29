// What a participant who is not in the room sees instead of the conversation (ADR 0001, D6). Pure: one decision per state, as keys.

import type { ParticipantStatus } from "../../shared/protocol.js";
import type { MessageKey } from "../i18n/index.js";

export interface MembershipFacts {
  /** Never `active`: the card is shown only to somebody who is outside. */
  status: Exclude<ParticipantStatus, "active">;
  /** The participant held a seat at some point (see `SessionView.you.admitted`). */
  admitted: boolean;
  /** The session has ended. */
  ended: boolean;
  /** Something of theirs was recorded on this device. */
  recorded: boolean;
}

export type MembershipKind = "lobby" | "lobbyLeft" | "denied" | "removed" | "left" | "ended";

export interface MembershipCardModel {
  kind: MembershipKind;
  title: MessageKey;
  body: MessageKey;
  /** "Leave" while waiting in the lobby (asks to confirm). */
  leaveLobby: boolean;
  /** "Join the room again" (the same participant takes a seat again). */
  rejoin: boolean;
  /** "Ask to join again" (a new join through the lobby, from the invite link kept in this browser). */
  askAgain: boolean;
  /** The upload line of what was recorded before. */
  upload: boolean;
}

/**
 * Seven places a person can stand, each with its own words: waiting for the host, left the waiting room, not let in, removed,
 * left the session (with or without a recording), and any of them once the session is over.
 */
export function membershipModel(facts: MembershipFacts): MembershipCardModel {
  const none = { leaveLobby: false, rejoin: false, askAgain: false, upload: false };
  if (facts.status === "waiting") {
    if (facts.ended) return { kind: "ended", title: "ended.title", body: "ended.body.lobby", ...none };
    return { kind: "lobby", title: "lobby.title", body: "lobby.body", ...none, leaveLobby: true };
  }
  if (facts.status === "removed") {
    if (!facts.admitted) return { kind: "denied", title: "denied.title", body: "denied.body", ...none };
    return { kind: "removed", title: "removed.title", body: "removed.body", ...none, upload: true };
  }
  if (!facts.admitted) {
    if (facts.ended) return { kind: "ended", title: "ended.title", body: "ended.body.lobby", ...none };
    return { kind: "lobbyLeft", title: "lobbyLeft.title", body: "lobbyLeft.body", ...none, askAgain: true };
  }
  return {
    kind: facts.ended ? "ended" : "left",
    title: facts.ended ? "ended.title" : "left.title",
    body: facts.ended ? "ended.body" : facts.recorded ? "left.body.recorded" : "left.body.nothing",
    ...none,
    rejoin: !facts.ended,
    upload: true,
  };
}

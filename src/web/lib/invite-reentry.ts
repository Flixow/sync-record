// Whether the invite link may open the join form again in a browser that already holds a participant of the session (ADR 0001, D6).

import type { ParticipantStatus } from "../../shared/protocol.js";

export interface ReentryFacts {
  /** The stored participant is the host's. */
  host: boolean;
  status: ParticipantStatus;
  /** The stored participant held a seat at some point. */
  admitted: boolean;
  /** Recordings of the stored participant on this device that are not uploaded yet. */
  unfinishedRecordings: number;
}

/**
 * The link of the invite opens the join form again (a new participant) for somebody who never got a seat (left the lobby, was denied)
 * and for somebody the host removed. The lobby and the lock are the control, not this browser's memory. Not offered while a
 * recording of the stored participant is still uploading: it needs that participant's token, and the room page keeps it.
 * A person who left after being admitted comes back as the same participant ("Join the room again"), not through the link.
 */
export function inviteOpensJoinForm(facts: ReentryFacts): boolean {
  if (facts.host || facts.unfinishedRecordings > 0) return false;
  return facts.status === "removed" || (facts.status === "left" && !facts.admitted);
}

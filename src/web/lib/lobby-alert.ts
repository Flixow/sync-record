// The host's signal that somebody waits in the lobby: who, the page title and when to chime. Pure.

import type { RosterEntry } from "../../shared/protocol.js";

/** The people waiting to be let in, oldest first (the roster keeps join order). Only the host is ever told about them. */
export function waitingPeople(roster: readonly RosterEntry[], viewerIsHost: boolean): RosterEntry[] {
  return viewerIsHost ? roster.filter((entry) => entry.status === "waiting") : [];
}

/** The title of the page with the number of people waiting in front of it: "(2) Session abc · SyncRecord". */
export function titleWithWaiting(title: string, waiting: number): string {
  return waiting > 0 ? `(${waiting}) ${title}` : title;
}

/**
 * The chime plays when somebody new is waiting, not for the same person on every roster update. `previous` is the set of ids the
 * last call saw; the result carries the new set and whether anyone in it is new.
 */
export function newlyWaiting(previous: ReadonlySet<string>, waiting: readonly RosterEntry[]): { ids: Set<string>; fresh: boolean } {
  const ids = new Set(waiting.map((entry) => entry.participantId));
  return { ids, fresh: waiting.some((entry) => !previous.has(entry.participantId)) };
}

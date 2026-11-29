import { describe, expect, it } from "vitest";
import { MAX_JOINS_PER_SESSION, MAX_PARTICIPANTS, MAX_WAITING, type ParticipantStatus } from "../../src/shared/protocol.js";
import { ABANDON_MS, decideJoin, isAbandoned, seatsUsed } from "../../src/server/seats.js";

const people = (...statuses: ParticipantStatus[]) => statuses.map((status) => ({ status }));
const times = (count: number, status: ParticipantStatus) => people(...Array<ParticipantStatus>(count).fill(status));
const open = { lobby: false, locked: false };

describe("seats", () => {
  it("a seat is an active participant; waiting, left and removed hold none", () => {
    expect(seatsUsed(people("active", "waiting", "left", "removed", "active"))).toBe(2);
  });
});

describe("decideJoin", () => {
  const cases: { name: string; participants: { status: ParticipantStatus }[]; settings: { lobby: boolean; locked: boolean }; expected: unknown }[] = [
    { name: "an open room seats the joiner", participants: people("active"), settings: open, expected: { status: "active" } },
    { name: "a lobby makes them wait", participants: people("active"), settings: { lobby: true, locked: false }, expected: { status: "waiting" } },
    { name: "the lock binds even with the lobby on", participants: people("active"), settings: { lobby: true, locked: true }, expected: { refused: "session_locked" } },
    { name: "a full room refuses", participants: times(MAX_PARTICIPANTS, "active"), settings: open, expected: { refused: "session_full" } },
    { name: "left and removed people do not count against the seats", participants: [...times(MAX_PARTICIPANTS - 1, "active"), ...times(5, "left"), ...times(5, "removed")], settings: open, expected: { status: "active" } },
    { name: "a full room still lets people wait in the lobby", participants: times(MAX_PARTICIPANTS, "active"), settings: { lobby: true, locked: false }, expected: { status: "waiting" } },
    { name: "the lobby has a bound", participants: [...people("active"), ...times(MAX_WAITING, "waiting")], settings: { lobby: true, locked: false }, expected: { refused: "lobby_full" } },
    { name: "one place left in the lobby", participants: [...people("active"), ...times(MAX_WAITING - 1, "waiting")], settings: { lobby: true, locked: false }, expected: { status: "waiting" } },
    { name: "joins ever made are bounded, left people included", participants: [...people("active"), ...times(MAX_JOINS_PER_SESSION - 1, "left")], settings: open, expected: { refused: "join_limit" } },
    { name: "the join limit is checked before the lobby bound", participants: times(MAX_JOINS_PER_SESSION, "removed"), settings: { lobby: true, locked: false }, expected: { refused: "join_limit" } },
    { name: "locked wins over a join limit", participants: times(MAX_JOINS_PER_SESSION, "removed"), settings: { lobby: false, locked: true }, expected: { refused: "session_locked" } },
  ];
  it.each(cases)("$name", ({ participants, settings, expected }) => {
    expect(decideJoin(participants, settings)).toEqual(expected);
  });
});

describe("isAbandoned", () => {
  const guest = { status: "active" as const, host: false };
  const gone = { hasTracks: false, online: false, lastSeenMs: 0 };

  it("is true exactly at ABANDON_MS since the guest was last seen, with nothing recorded and no stream", () => {
    expect(isAbandoned(guest, gone, ABANDON_MS - 1)).toBe(false);
    expect(isAbandoned(guest, gone, ABANDON_MS)).toBe(true);
  });

  const cases = [
    { name: "the host never abandons", participant: { status: "active" as const, host: true }, facts: gone },
    { name: "a guest with a declared track keeps the seat while offline: their recording is in the session", participant: guest, facts: { ...gone, hasTracks: true } },
    { name: "a guest with an open event stream is there", participant: guest, facts: { ...gone, online: true } },
    { name: "only active guests hold a seat to lose", participant: { status: "waiting" as const, host: false }, facts: gone },
    { name: "a guest who left has nothing to abandon", participant: { status: "left" as const, host: false }, facts: gone },
  ];
  it.each(cases)("is false: $name", ({ participant, facts }) => {
    expect(isAbandoned(participant, facts, ABANDON_MS * 10)).toBe(false);
  });
});

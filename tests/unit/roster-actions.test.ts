import { describe, expect, it } from "vitest";
import { canMuteAll, rosterActions, seatInfo, type RosterActionFacts } from "../../src/web/lib/roster-actions.js";

const HOST = { participantId: "p1", host: true };
type Patch = Omit<Partial<RosterActionFacts>, "target"> & { target?: Partial<RosterActionFacts["target"]> };
const base = (patch: Patch = {}): RosterActionFacts => ({
  viewer: HOST,
  callEnabled: true,
  seatsUsed: 2,
  maxSeats: 4,
  ...patch,
  target: { participantId: "p2", host: false, status: "active", online: true, ...patch.target },
});

describe("which moderation actions the host is offered", () => {
  const cases: { name: string; facts: RosterActionFacts; actions: string[]; blocked?: boolean }[] = [
    { name: "an online guest in a conversation: mute and remove", facts: base(), actions: ["mute", "remove"] },
    { name: "an offline guest cannot be muted, only removed", facts: base({ target: { online: false } }), actions: ["remove"] },
    { name: "without a conversation on the server there is nothing to mute", facts: base({ callEnabled: false }), actions: ["remove"] },
    { name: "the host is never a target of anybody", facts: base({ target: { participantId: "p1", host: true } }), actions: [] },
    { name: "the host cannot remove themselves, even if the roster marks them oddly", facts: base({ target: { participantId: "p1", host: false } }), actions: [] },
    { name: "a guest is not offered anything about anyone", facts: base({ viewer: { participantId: "p3", host: false } }), actions: [] },
    { name: "a waiting person with a free seat: admit or deny", facts: base({ target: { status: "waiting" } }), actions: ["admit", "deny"] },
    { name: "a waiting person when every seat is taken: only deny, and the panel says why", facts: base({ seatsUsed: 4, target: { status: "waiting" } }), actions: ["deny"], blocked: true },
    { name: "one seat left is enough to admit", facts: base({ seatsUsed: 3, target: { status: "waiting" } }), actions: ["admit", "deny"] },
    { name: "somebody who left or was removed is not moderated", facts: base({ target: { status: "removed" } }), actions: [] },
  ];
  it.each(cases)("$name", ({ facts, actions, blocked }) => {
    const set = rosterActions(facts);
    expect(set.actions).toEqual(actions);
    expect(set.admitBlockedByFullRoom).toBe(blocked ?? false);
  });
});

describe("mute everyone", () => {
  const guest = { host: false, status: "active" as const, online: true };
  it.each([
    ["the host with an online guest in a conversation", true, true, [{ host: true, status: "active" as const, online: true }, guest], true],
    ["a guest never sees it", false, true, [guest], false],
    ["no conversation on the server", true, false, [guest], false],
    ["only the host is there", true, true, [{ host: true, status: "active" as const, online: true }], false],
    ["the only guest is offline", true, true, [{ ...guest, online: false }], false],
    ["the only other person is still in the lobby", true, true, [{ ...guest, status: "waiting" as const }], false],
  ])("%s", (_name, host, callEnabled, roster, expected) => {
    expect(canMuteAll(host, callEnabled, roster)).toBe(expected);
  });
});

describe("the seat counter", () => {
  it.each([
    [3, 4, 0, { used: 3, max: 4, full: false, admissionBlocked: false }],
    [4, 4, 0, { used: 4, max: 4, full: true, admissionBlocked: false }],
    [4, 4, 2, { used: 4, max: 4, full: true, admissionBlocked: true }],
    [2, 4, 3, { used: 2, max: 4, full: false, admissionBlocked: false }],
  ])("%i of %i seats with %i waiting", (used, max, waiting, expected) => {
    expect(seatInfo(used, max, waiting)).toEqual(expected);
  });
});

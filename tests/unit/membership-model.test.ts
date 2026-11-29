import { describe, expect, it } from "vitest";
import { inviteOpensJoinForm } from "../../src/web/lib/invite-reentry.js";
import { membershipModel, type MembershipFacts } from "../../src/web/lib/membership-model.js";

const facts = (patch: Partial<MembershipFacts>): MembershipFacts => ({ status: "waiting", admitted: false, ended: false, recorded: false, ...patch });

describe("which screen a person outside the room sees", () => {
  it("waits in the lobby, may leave it, and nothing else is offered", () => {
    expect(membershipModel(facts({}))).toMatchObject({ kind: "lobby", leaveLobby: true, rejoin: false, askAgain: false, upload: false });
  });

  it("has left the waiting room: a fresh request, not a rejoin (the collector would refuse it with not_admitted)", () => {
    expect(membershipModel(facts({ status: "left" }))).toMatchObject({ kind: "lobbyLeft", title: "lobbyLeft.title", askAgain: true, rejoin: false, upload: false });
  });

  it("was denied: told so, nothing to join again with and nothing to upload", () => {
    expect(membershipModel(facts({ status: "removed" }))).toMatchObject({ kind: "denied", title: "denied.title", leaveLobby: false, rejoin: false, askAgain: false, upload: false });
  });

  it("was removed after having a seat: the upload of what they recorded is the point of the screen", () => {
    expect(membershipModel(facts({ status: "removed", admitted: true }))).toMatchObject({ kind: "removed", upload: true, rejoin: false });
  });

  it("left the session: the wording depends on whether anything was recorded", () => {
    expect(membershipModel(facts({ status: "left", admitted: true, recorded: true }))).toMatchObject({ kind: "left", body: "left.body.recorded", rejoin: true });
    expect(membershipModel(facts({ status: "left", admitted: true, recorded: false }))).toMatchObject({ kind: "left", body: "left.body.nothing", rejoin: true });
  });

  it("once the session has ended nobody is offered Leave, Join again or Ask again", () => {
    for (const status of ["waiting", "left"] as const) {
      for (const admitted of [false, true]) {
        expect(membershipModel(facts({ status, admitted, ended: true })), `${status} admitted=${admitted}`).toMatchObject({ kind: "ended", leaveLobby: false, rejoin: false, askAgain: false });
      }
    }
    expect(membershipModel(facts({ status: "waiting", ended: true })).body).toBe("ended.body.lobby");
    expect(membershipModel(facts({ status: "left", admitted: true, ended: true })).body).toBe("ended.body");
  });
});

describe("the invite link in a browser that already holds a participant", () => {
  const reentry = (patch: Partial<Parameters<typeof inviteOpensJoinForm>[0]>) => inviteOpensJoinForm({ host: false, status: "active", admitted: true, unfinishedRecordings: 0, ...patch });

  it("opens the join form again for somebody who never got a seat, or was removed", () => {
    expect(reentry({ status: "left", admitted: false })).toBe(true);
    expect(reentry({ status: "removed", admitted: false })).toBe(true);
    expect(reentry({ status: "removed", admitted: true })).toBe(true);
  });

  it("keeps the room for everybody who still belongs to it", () => {
    expect(reentry({ status: "active" })).toBe(false);
    expect(reentry({ status: "waiting", admitted: false })).toBe(false);
    expect(reentry({ status: "left", admitted: true })).toBe(false); // "Join the room again" is theirs, as the same participant
    expect(reentry({ host: true, status: "removed" })).toBe(false);
  });

  it("never throws away a participant whose recording is still uploading: that needs the participant's token", () => {
    expect(reentry({ status: "removed", unfinishedRecordings: 1 })).toBe(false);
    expect(reentry({ status: "left", admitted: false, unfinishedRecordings: 2 })).toBe(false);
  });
});

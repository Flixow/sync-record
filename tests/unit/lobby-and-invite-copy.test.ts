import { describe, expect, it } from "vitest";
import type { RosterEntry } from "../../src/shared/protocol.js";
import { formatInviteExpiry, inviteExpiresAtMs } from "../../src/web/lib/invite-expiry.js";
import { newlyWaiting, titleWithWaiting, waitingPeople } from "../../src/web/lib/lobby-alert.js";
import { muteAllNotice, muteNotice } from "../../src/web/lib/mute-notice.js";

const entry = (id: string, patch: Partial<RosterEntry> = {}): RosterEntry => ({ participantId: id, name: id, host: false, online: true, status: "active", state: "idle", kinds: [], ...patch });
const token = (claims: Record<string, unknown>): string => `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

describe("when the invite link stops working", () => {
  it("reads the expiry from the token the collector issued", () => {
    expect(inviteExpiresAtMs(token({ sid: "s", role: "invite", exp: 1_800_000_000_000 }))).toBe(1_800_000_000_000);
  });
  it("shows nothing rather than a wrong date for anything it cannot read", () => {
    for (const bad of [undefined, "", "no-dot", "!!!.sig", token({ sid: "s" }), token({ exp: "tomorrow" }), `${Buffer.from("not json").toString("base64url")}.sig`]) {
      expect(inviteExpiresAtMs(bad), String(bad)).toBeNull();
    }
  });
  it("writes the date and the time in the language of the page", () => {
    const at = Date.UTC(2026, 11, 7, 12, 30);
    expect(formatInviteExpiry(at, "en")).toMatch(/Dec/);
    expect(formatInviteExpiry(at, "pl")).toMatch(/gru/);
  });
});

describe("the host's lobby signal", () => {
  const roster = [entry("host", { host: true }), entry("a", { status: "waiting" }), entry("b"), entry("c", { status: "waiting" })];
  it("is for the host only, and lists the people who wait in join order", () => {
    expect(waitingPeople(roster, true).map((item) => item.participantId)).toEqual(["a", "c"]);
    expect(waitingPeople(roster, false)).toEqual([]);
  });
  it("puts the number in front of the page title, and nothing when nobody waits", () => {
    expect(titleWithWaiting("Session abc · SyncRecord", 2)).toBe("(2) Session abc · SyncRecord");
    expect(titleWithWaiting("Session abc · SyncRecord", 0)).toBe("Session abc · SyncRecord");
  });
  it("chimes once for each newcomer, not on every update of the same people", () => {
    const first = newlyWaiting(new Set(), waitingPeople(roster, true));
    expect(first.fresh).toBe(true);
    expect(newlyWaiting(first.ids, waitingPeople(roster, true)).fresh).toBe(false);
    expect(newlyWaiting(first.ids, waitingPeople([...roster, entry("d", { status: "waiting" })], true)).fresh).toBe(true);
    expect(newlyWaiting(first.ids, []).fresh).toBe(false);
  });
});

describe("what the host is told after Mute", () => {
  it("nothing when the microphone was muted: the tile shows it", () => {
    expect(muteNotice({ muted: ["p2"] }, "Bartek")).toBeNull();
  });
  it("says why nothing happened", () => {
    expect(muteNotice({ muted: [], skipped: "not_in_call" }, "Bartek")).toEqual({ kind: "warn", key: "mod.mute.notInCall", params: { name: "Bartek" } });
    expect(muteNotice({ muted: [], skipped: "mic_off" }, "Bartek")).toEqual({ kind: "info", key: "mod.mute.alreadyOff", params: { name: "Bartek" } });
  });
  it("Mute everyone says so only when nobody had a live microphone", () => {
    expect(muteAllNotice({ muted: [] })).toMatchObject({ key: "mod.muteAll.nobody" });
    expect(muteAllNotice({ muted: ["p2", "p3"] })).toBeNull();
  });
});

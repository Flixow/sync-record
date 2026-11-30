import { afterEach, describe, expect, it } from "vitest";
import { loadCredentials } from "../../src/web/lib/api.js";
import type { Manifest, ParticipantStatus, RosterEntry } from "../../src/shared/protocol.js";
import type { Harness } from "./room-harness.js";
import { createHarness, idleTake, recordingTake, settle, until } from "./room-harness.js";

let h: Harness | null = null;
afterEach(() => {
  h?.room.dispose();
  h = null;
});

const entry = (participantId: string, patch: Partial<RosterEntry> = {}): RosterEntry => ({
  participantId,
  name: participantId,
  host: false,
  status: "active",
  online: true,
  state: "idle",
  kinds: [],
  ...patch,
});

describe("a refusal that says where the participant stands (ADR D3)", () => {
  // The collector answers any call of someone who is not in the room with 403 and one of these codes.
  const cases: { collector: ParticipantStatus; code: string; shows: ParticipantStatus }[] = [
    { collector: "waiting", code: "not_admitted", shows: "waiting" },
    { collector: "removed", code: "removed", shows: "removed" },
    { collector: "left", code: "left", shows: "left" },
  ];

  it.each(cases)("403 $code on any call turns the page into the $shows state, with the wording of the code and no raw code", async ({ collector, shows }) => {
    h = createHarness({ callEnabled: true });
    await h.room.init();
    expect(h.room.isActive).toBe(true);

    h.collector.status = collector;
    await h.room.startTake(); // a host call: refused with 403
    await until(() => h!.room.session.status === shows, `status ${shows}`);

    expect(h.room.isActive).toBe(false);
    const text = h.room.notices.at(-1)?.text ?? "";
    expect(text).not.toMatch(/not_admitted|removed$|left$/); // a sentence, not the code
    expect(text.length).toBeGreaterThan(10);
  });

  it("does not offer 'leave the session' to somebody who is not in the room", async () => {
    h = createHarness();
    await h.room.init();
    h.collector.status = "removed";
    await h.room.startTake();
    await until(() => h!.room.session.status === "removed");
    expect(h.room.canLeave).toBe(false);
  });
});

describe("the lobby", () => {
  it("shows the lobby state without touching a seat, the clock, the call or the roster, and follows the admission", async () => {
    h = createHarness({ status: "waiting", callEnabled: true });
    h.collector.roster = [entry("p1-host", { host: true }), entry("p2")];
    h.collector.seatsUsed = 2;
    await h.room.init();

    expect(h.room.session.status).toBe("waiting");
    expect(h.room.isActive).toBe(false);
    expect(h.room.roster).toEqual([]); // the collector sends nothing about the room to somebody who is not in it
    expect(h.room.session.seatsUsed).toBe(0);
    expect(h.collector.count("POST", "/status")).toBe(0);
    expect(h.collector.count("POST", "/clock")).toBe(0);
    expect(h.room.notices).toEqual([]); // waiting is a state of the page, not an error

    h.collector.status = "active";
    h.events.emit({ type: "you", status: "active" });
    await until(() => h!.room.isActive, "admitted");
    await until(() => h!.room.roster.length === 2, "roster after admission");
    expect(h.room.session.seatsUsed).toBe(2);
  });

  it("somebody who was let in joins the conversation by themselves, as the lobby promised; coming back after leaving stays a click", async () => {
    h = createHarness({ status: "waiting", callEnabled: true });
    h.collector.admitted = false;
    await h.room.init();
    expect(h.room.session.admitted).toBe(false);
    expect(h.room.call).toBeNull(); // no conversation for somebody in the lobby

    h.collector.status = "active";
    h.collector.admitted = true;
    h.events.emit({ type: "you", status: "active" });
    await until(() => h!.room.call?.connected === true, "in the conversation without a click");
    expect(h.room.session.admitted).toBe(true);

    await h.room.leaveSession();
    await h.room.rejoin();
    await settle(5);
    expect(h.room.session.status).toBe("active");
    expect(h.room.call?.state).toBe("off");
  });

  it("leaving the lobby ends the visit with the 'left' state, and the page knows the person never held a seat", async () => {
    h = createHarness({ status: "waiting" });
    h.collector.admitted = false;
    await h.room.init();
    await h.room.leaveLobby();
    expect(h.room.session.status).toBe("left");
    expect(h.collector.count("POST", "/leave")).toBe(1);
    expect(h.room.session.admitted).toBe(false);
  });

  it("asks to join again through the invite link kept in this browser: a new participant is stored, the old one stays what it was", async () => {
    h = createHarness({ status: "waiting" });
    h.collector.admitted = false;
    h.room.creds.inviteToken = "the-invite";
    await h.room.init();
    await h.room.leaveLobby();

    expect(await h.room.askToJoinAgain()).toBe(true);
    expect(h.collector.joinedWith).toBe("the-invite");
    expect(loadCredentials(h.room.sid)).toMatchObject({ participantId: "p9-again", participantToken: "joined-token", host: false, inviteToken: "the-invite" });
  });

  it("says the link is no good when the invite has expired, and keeps the stored participant", async () => {
    h = createHarness({ status: "waiting" });
    h.collector.admitted = false;
    h.collector.joinAnswer = null;
    h.room.creds.inviteToken = "old-invite";
    await h.room.init();
    await h.room.leaveLobby();
    const before = loadCredentials(h.room.sid);

    expect(await h.room.askToJoinAgain()).toBe(false);
    expect(h.room.notices.at(-1)?.text).toMatch(/fresh link/);
    expect(loadCredentials(h.room.sid)).toEqual(before);
  });

  it("has nothing to ask with when this browser never kept an invite", async () => {
    h = createHarness({ status: "waiting" });
    await h.room.init();
    expect(await h.room.askToJoinAgain()).toBe(false);
    expect(h.collector.joinedWith).toBeNull();
  });
});

describe("events of a new stream", () => {
  it("apply the initial settings, take and you without waiting for a roster", async () => {
    h = createHarness({ callEnabled: true });
    await h.room.init();

    h.events.emit({ type: "settings", settings: { lobby: false, locked: true, autoTake: false, studio: null } });
    h.events.emit({ type: "take", take: recordingTake(2) });
    h.events.emit({ type: "you", status: "active" }); // the status it already has: nothing to do
    await settle();

    expect(h.room.session.settings).toEqual({ lobby: false, locked: true, autoTake: false, studio: null });
    expect(h.room.session.take.number).toBe(2);
    expect(h.room.session.take.state).toBe("recording");
    expect(h.room.isActive).toBe(true);
  });

  it("handles you:removed arriving before any roster, and a roster after it does not give the seat back", async () => {
    h = createHarness({ callEnabled: true });
    h.collector.seatsUsed = 2;
    await h.room.init();
    expect(h.room.roster).toEqual([]);

    h.events.emit({ type: "you", status: "removed" }); // the first thing on the stream
    await until(() => h!.room.session.status === "removed", "removed");
    expect(h.room.isActive).toBe(false);
    expect(h.room.call?.state).toBe("off");
    expect(h.events.closed).toBe(true); // the collector closed it and refuses a new one: the page must not call that "offline"

    h.events.emit({ type: "roster", roster: [entry("p1-host", { host: true }), entry("p2"), entry("p3")] });
    await settle();
    expect(h.room.session.status).toBe("removed");
    expect(h.room.session.seatsUsed).not.toBe(3); // an outsider never counts seats from a stray roster
  });

  it("counts seats from the roster for an active participant", async () => {
    h = createHarness();
    await h.room.init();
    h.events.emit({ type: "roster", roster: [entry("p1-host", { host: true }), entry("p2"), entry("p3", { status: "waiting" })] });
    expect(h.room.session.seatsUsed).toBe(2); // the waiting person has no seat
  });
});

describe("coming back with POST /rejoin", () => {
  async function leftRoom(): Promise<Harness> {
    h = createHarness({ callEnabled: true });
    await h.room.init();
    await h.room.leaveSession();
    expect(h.room.session.status).toBe("left");
    return h;
  }

  it("takes a seat again: new token, the view, the devices and the presence are set up once more", async () => {
    const harness = await leftRoom();
    const statusBefore = harness.collector.count("POST", "/status");
    const viewsBefore = harness.collector.count("GET", "/");

    await harness.room.rejoin();

    expect(harness.collector.count("POST", "/rejoin")).toBe(1);
    expect(harness.room.session.status).toBe("active");
    expect(harness.room.isActive).toBe(true);
    expect(harness.collector.count("GET", "/")).toBeGreaterThan(viewsBefore);
    await until(() => harness.collector.count("POST", "/status") > statusBefore, "presence sent again"); // the collector forgot it when the person left
    expect(loadCredentials(harness.room.sid)?.participantToken).toBe("rejoined-token"); // the new token is kept for the next reload
  });

  it("is only possible after leaving", async () => {
    h = createHarness();
    await h.room.init();
    await h.room.rejoin();
    expect(h.collector.count("POST", "/rejoin")).toBe(0);
  });

  it("a removal is final: the collector answers 403 removed and the page shows the removed state", async () => {
    const harness = await leftRoom();
    harness.collector.status = "removed";
    await harness.room.rejoin();
    await until(() => harness.room.session.status === "removed", "removed state");
    expect(harness.room.isActive).toBe(false);
  });

  it("a session that ended refuses the way back with a sentence", async () => {
    const harness = await leftRoom();
    harness.collector.ended = true;
    await harness.room.rejoin();
    expect(harness.room.session.status).toBe("left");
    expect(harness.room.notices.at(-1)?.text).toBe("This session has ended.");
  });

  it("an abandoned seat is announced as `you: active` after the host's room made room: the page rejoins by itself", async () => {
    h = createHarness();
    await h.room.init();
    h.collector.status = "left"; // the seat was released lazily, with no event
    await h.room.startTake();
    await until(() => h!.room.session.status === "left", "left");

    h.collector.status = "active";
    h.events.emit({ type: "you", status: "active" });
    await until(() => h!.room.isActive, "active again");
    expect(h.room.session.status).toBe("active");
  });
});

describe("a device that is not recorded", () => {
  it("tells the roster once that it is call only, with no recording state", async () => {
    h = createHarness({ callEnabled: true, recordingMissing: ["OPFS"] });
    await h.room.init();
    expect(h.room.mode).toBe("callOnly");
    h.room.setHeadphones("yes");
    await settle();

    const bodies = h.collector.requests.filter((request) => request.method === "POST" && request.path === "/status").map((request) => request.body);
    expect(bodies).toEqual([{ state: "idle", kinds: [], callOnly: true }]);
  });
});

describe("the host's view of uploads after a take", () => {
  const manifest = (status: "receiving" | "ok"): Manifest =>
    ({
      participants: [
        { participantId: "p1-host", displayName: "Host", host: true, tracks: [{ status: "ok", bytesReceived: 10 }] },
        { participantId: "p2", displayName: "Bartek", host: false, tracks: [{ status, bytesReceived: 2048 }] },
      ],
    }) as unknown as Manifest;

  it("polls who is still sending when a take stops", async () => {
    h = createHarness();
    h.collector.manifest = manifest("receiving");
    await h.room.init();
    h.events.emit({ type: "take", take: recordingTake(1) });
    h.events.emit({ type: "take", take: idleTake(1) });
    await until(() => h!.room.uploads.some((upload) => upload.participantId === "p2" && upload.receiving === 1), "p2 still receiving");
    expect(h.room.uploads.find((upload) => upload.participantId === "p1-host")?.receiving).toBe(0);
  });
});

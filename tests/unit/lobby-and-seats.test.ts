import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ABANDON_MS } from "../../src/server/seats.js";
import { MAX_JOINS_PER_SESSION, MAX_PARTICIPANTS, MAX_WAITING, type RosterEntry } from "../../src/shared/protocol.js";
import { api, createSession, joinAs, LIVEKIT_ENV, manualClock, openEvents, route, startServer, type Created, type TestServer } from "./helpers.js";

let server: TestServer;
afterEach(async () => {
  await server.close();
});

const START = Date.now();
const declare = (trackId: string) => ({
  trackId,
  kind: "audio",
  mime: "audio/webm;codecs=opus",
  settings: { sampleRate: 48000 },
  startClientMs: START,
  startCallClientMs: START - 10,
  offsetMs: 25,
  rttMs: 8,
  clockSamples: [],
});
const TRACK_A = "11111111-2222-3333-4444-555555555501";
const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

const post = (path: string, token: string, json: unknown = {}) => api(server, "POST", path, { token, json });

async function seatGuest(host: Created, name: string) {
  const joined = await joinAs(server, host, name);
  expect(joined.status).toBe(201);
  return joined.guest;
}

const hostSees = async (host: Created): Promise<{ seatsUsed: number; roster: RosterEntry[] }> =>
  (await api(server, "GET", route(host.sessionId), { token: host.participantToken })).body as unknown as { seatsUsed: number; roster: RosterEntry[] };

describe("lobby", () => {
  it("makes a joiner wait: no seat, a token that works, a roster only the host reads", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const joined = await joinAs(server, host, "Bob");
    expect(joined.status).toBe(201);
    expect(joined.guest).toMatchObject({ participantId: "p2-bob", status: "waiting" });

    const hostView = await hostSees(host);
    expect(hostView.seatsUsed).toBe(1);
    expect(hostView.roster.map((entry) => [entry.participantId, entry.status])).toEqual([
      ["p1-host", "active"],
      ["p2-bob", "waiting"],
    ]);
    const guestView = (await api(server, "GET", route(host.sessionId), { token: joined.guest.participantToken })).body;
    expect(guestView).toMatchObject({ you: { participantId: "p2-bob", host: false, status: "waiting" }, seatsUsed: 1, roster: [] });
  });

  it("admits into a seat, tells the guest, and refuses to admit past the seats until one is freed", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on", RATE_LIMIT: "off" });
    const host = await createSession(server);
    const waiting = [];
    for (let i = 0; i < MAX_PARTICIPANTS + 1; i += 1) waiting.push((await joinAs(server, host, `G${i}`)).guest);
    const first = waiting[0]!;
    const feed = await openEvents(server, host.sessionId, first.participantToken);

    for (const guest of waiting.slice(0, MAX_PARTICIPANTS - 1)) {
      const admitted = await post(route(host.sessionId, `/participants/${guest.participantId}/admit`), host.participantToken);
      expect(admitted).toMatchObject({ status: 200, body: { participantId: guest.participantId, status: "active" } });
    }
    expect(await feed.next((event) => event.type === "you" && event.status === "active")).toEqual({ type: "you", status: "active" });
    expect((await hostSees(host)).seatsUsed).toBe(MAX_PARTICIPANTS);

    const last = waiting[MAX_PARTICIPANTS]!;
    const full = await post(route(host.sessionId, `/participants/${last.participantId}/admit`), host.participantToken);
    expect(full).toMatchObject({ status: 409, body: { error: "session_full" } });

    await post(route(host.sessionId, `/participants/${first.participantId}/remove`), host.participantToken);
    expect(await post(route(host.sessionId, `/participants/${last.participantId}/admit`), host.participantToken)).toMatchObject({ status: 200, body: { status: "active", seatsUsed: MAX_PARTICIPANTS } });
    feed.close();
  });

  it("denies: the person is out, their stream ends after a final `you`, and a second decision on them is a conflict", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    const feed = await openEvents(server, host.sessionId, bob.participantToken);
    const denied = await post(route(host.sessionId, `/participants/${bob.participantId}/deny`), host.participantToken);
    expect(denied).toMatchObject({ status: 200, body: { status: "removed", seatsUsed: 1 } });
    expect(await feed.next((event) => event.type === "you" && event.status === "removed")).toBeTruthy();
    await feed.closed;
    expect(await post(route(host.sessionId, `/participants/${bob.participantId}/admit`), host.participantToken)).toMatchObject({ status: 409, body: { error: "not_waiting" } });
    expect(await post(route(host.sessionId, `/participants/${bob.participantId}/deny`), host.participantToken)).toMatchObject({ status: 409, body: { error: "not_waiting" } });
    expect(await post(route(host.sessionId, "/participants/p99-nobody/admit"), host.participantToken)).toMatchObject({ status: 404, body: { error: "participant_not_found" } });
  });

  it("bounds the lobby: the ninth person waiting is refused", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on", RATE_LIMIT: "off" });
    const host = await createSession(server);
    for (let i = 0; i < MAX_WAITING; i += 1) expect((await joinAs(server, host, `W${i}`)).status).toBe(201);
    expect(await joinAs(server, host, "One too many")).toMatchObject({ status: 409, body: { error: "lobby_full" } });
  });

  it("lets only the host decide", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    const admitted = await post(route(host.sessionId, `/participants/${bob.participantId}/admit`), host.participantToken);
    expect(admitted.status).toBe(200);
    const carol = (await joinAs(server, host, "Carol")).guest;
    for (const action of ["admit", "deny", "remove", "mute"]) {
      expect(await post(route(host.sessionId, `/participants/${carol.participantId}/${action}`), bob.participantToken)).toMatchObject({ status: 403, body: { error: "host_only" } });
    }
    expect(await post(route(host.sessionId, "/participants/mute-all"), bob.participantToken)).toMatchObject({ status: 403 });
    expect(await post(route(host.sessionId, "/take/start"), bob.participantToken)).toMatchObject({ status: 403, body: { error: "host_only" } });
    expect(await api(server, "PATCH", route(host.sessionId, "/settings"), { token: bob.participantToken, json: { locked: true } })).toMatchObject({ status: 403, body: { error: "host_only" } });
  });
});

describe("what a participant in the lobby may do", () => {
  it("reads the view, listens and leaves; everything else is 403 not_admitted", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on", ...LIVEKIT_ENV });
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    const sid = host.sessionId;

    expect((await api(server, "GET", route(sid), { token: bob.participantToken })).status).toBe(200);
    const feed = await openEvents(server, sid, bob.participantToken);
    feed.close();

    const refused = [
      await post(route(sid, "/call-token"), bob.participantToken),
      await post(route(sid, "/status"), bob.participantToken, { state: "ready", kinds: ["audio"] }),
      await post(route(sid, "/tracks"), bob.participantToken, declare(TRACK_A)),
      await api(server, "GET", route(sid, `/tracks/${TRACK_A}`), { token: bob.participantToken }),
      await api(server, "PUT", route(sid, `/tracks/${TRACK_A}/data?offset=0`), { token: bob.participantToken, body: Buffer.from("x"), headers: { "x-sha256": sha(Buffer.from("x")) } }),
      await post(route(sid, `/tracks/${TRACK_A}/finalize`), bob.participantToken, { totalBytes: 0, chunkCount: 0, endClientMs: null, endReason: "stopped", clockSamples: [], markers: [] }),
    ];
    for (const response of refused) expect(response).toMatchObject({ status: 403, body: { error: "not_admitted" } });

    expect(await post(route(sid, "/leave"), bob.participantToken)).toMatchObject({ status: 200, body: { status: "left" } });
  });
});

describe("lock", () => {
  it("refuses new joins with a valid invite, lobby or not, and lets the host unlock", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const locked = await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { locked: true } });
    expect(locked).toMatchObject({ status: 200, body: { settings: { lobby: true, locked: true, autoTake: true } } });
    expect(await joinAs(server, host, "Bob")).toMatchObject({ status: 409, body: { error: "session_locked" } });
    await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { locked: false, lobby: false } });
    expect(await joinAs(server, host, "Bob")).toMatchObject({ status: 201, body: { status: "active" } });
  });

  it("does not shut out people who are already in or who left: they come back with their own token", async () => {
    server = await startServer({ LOBBY_DEFAULT: "off" });
    const host = await createSession(server);
    const bob = await seatGuest(host, "Bob");
    const carol = await seatGuest(host, "Carol");
    await post(route(host.sessionId, "/leave"), carol.participantToken);
    await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { locked: true, lobby: true } });

    expect((await api(server, "GET", route(host.sessionId), { token: bob.participantToken })).body).toMatchObject({ you: { status: "active" }, settings: { locked: true } });
    expect(await post(route(host.sessionId, "/rejoin"), carol.participantToken)).toMatchObject({ status: 200, body: { status: "active", participantId: carol.participantId } });
  });

  it("rejects a settings body that is not boolean and accepts a partial one", async () => {
    server = await startServer();
    const host = await createSession(server);
    expect(await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { lobby: "yes" } })).toMatchObject({ status: 400, body: { error: "invalid_field", field: "lobby" } });
    expect(await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { lobby: true } })).toMatchObject({ body: { settings: { lobby: true, locked: false, autoTake: true } } });
  });

  it("starts a session with auto take on, lets the host switch it, and keeps it for a session saved before it existed off", async () => {
    server = await startServer();
    const host = await createSession(server);
    const view = async () => (await api(server, "GET", route(host.sessionId), { token: host.participantToken })).body;
    expect(await view()).toMatchObject({ settings: { autoTake: true } });
    expect(await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { autoTake: false } })).toMatchObject({ body: { settings: { autoTake: false } } });
    expect(await view()).toMatchObject({ settings: { autoTake: false } });
    expect(await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { autoTake: 1 } })).toMatchObject({ status: 400, body: { error: "invalid_field", field: "autoTake" } });
    await server.close();

    server = await startServer({ AUTO_TAKE_DEFAULT: "off" });
    const manual = await createSession(server);
    expect((await api(server, "GET", route(manual.sessionId), { token: manual.participantToken })).body).toMatchObject({ settings: { autoTake: false } });
  });

  it("tells somebody with the invite link whether they will wait in a lobby, and nobody else", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    expect(await api(server, "GET", route(host.sessionId, "/join-info"), { token: host.inviteToken })).toMatchObject({ status: 200, body: { lobby: true } });
    await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { lobby: false } });
    expect(await api(server, "GET", route(host.sessionId, "/join-info"), { token: host.inviteToken })).toMatchObject({ status: 200, body: { lobby: false } });
    expect((await api(server, "GET", route(host.sessionId, "/join-info"), { token: host.participantToken })).status).toBe(403); // a participant token is not an invite
    expect((await api(server, "GET", route(host.sessionId, "/join-info"))).status).toBe(401);
    await api(server, "POST", route(host.sessionId, "/end"), { token: host.participantToken, json: { force: true } });
    expect(await api(server, "GET", route(host.sessionId, "/join-info"), { token: host.inviteToken })).toMatchObject({ status: 409, body: { error: "session_ended" } });
  });

  it("broadcasts `settings` to the people in the session", async () => {
    server = await startServer();
    const host = await createSession(server);
    const bob = await seatGuest(host, "Bob");
    const feed = await openEvents(server, host.sessionId, bob.participantToken);
    await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { locked: true } });
    expect(await feed.next((event) => event.type === "settings" && event.settings.locked)).toMatchObject({ settings: { lobby: false, locked: true, autoTake: true } });
    feed.close();
  });
});

describe("seats", () => {
  it("are freed by leaving, and the participant ids stay unique", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server);
    const guests = [];
    for (const name of ["B", "C", "D"]) guests.push(await seatGuest(host, name));
    expect(await joinAs(server, host, "E")).toMatchObject({ status: 409, body: { error: "session_full" } });

    expect(await post(route(host.sessionId, "/leave"), guests[0]!.participantToken)).toMatchObject({ status: 200, body: { status: "left", seatsUsed: 3 } });
    expect(await post(route(host.sessionId, "/leave"), guests[0]!.participantToken)).toMatchObject({ status: 200, body: { status: "left", seatsUsed: 3 } }); // idempotent
    const replacement = await joinAs(server, host, "B");
    expect(replacement).toMatchObject({ status: 201, body: { status: "active", participantId: "p5-b" } });
    expect(guests[0]!.participantId).toBe("p2-b");
  });

  it("are not freed by the host, who has to end the session instead of leaving", async () => {
    server = await startServer();
    const host = await createSession(server);
    expect(await post(route(host.sessionId, "/leave"), host.participantToken)).toMatchObject({ status: 409, body: { error: "host_cannot_leave" } });
  });

  it("go to exactly one of several requests racing for the last seat", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server);
    await seatGuest(host, "B");
    await seatGuest(host, "C"); // 3 of 4 seats
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => joinAs(server, host, `Racer ${i}`)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error === "session_full")).toBe(true);
    expect((await hostSees(host)).seatsUsed).toBe(MAX_PARTICIPANTS);
  });

  it("go to exactly one of several admissions racing for the last seat", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on", RATE_LIMIT: "off" });
    const host = await createSession(server);
    const waiting = await Promise.all(Array.from({ length: 6 }, (_, i) => joinAs(server, host, `W${i}`)));
    for (const w of waiting.slice(0, 2)) await post(route(host.sessionId, `/participants/${w.guest.participantId}/admit`), host.participantToken);
    const results = await Promise.all(waiting.slice(2).map((w) => post(route(host.sessionId, `/participants/${w.guest.participantId}/admit`), host.participantToken)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error === "session_full")).toBe(true);
  });

  it("stop counting joins for the cap on seats but not for the lifetime cap of joins", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server);
    for (let i = 1; i < MAX_JOINS_PER_SESSION; i += 1) {
      const guest = await seatGuest(host, `Guest ${i}`);
      await post(route(host.sessionId, "/leave"), guest.participantToken);
    }
    expect((await hostSees(host)).seatsUsed).toBe(1);
    expect(await joinAs(server, host, "Late")).toMatchObject({ status: 409, body: { error: "join_limit" } });
  });
});

describe("abandoned seats", () => {
  it("are freed when a seat is needed, never from a guest with a track, an open stream or a recent visit", async () => {
    const clock = manualClock();
    server = await startServer({ RATE_LIMIT: "off" }, undefined, { now: clock.now });
    const host = await createSession(server);
    const recorder = await seatGuest(host, "Rec"); // declared a track, then went offline
    const listener = await seatGuest(host, "Listener"); // keeps an event stream open
    const ghost = await seatGuest(host, "Ghost"); // did nothing
    await post(route(host.sessionId, "/tracks"), recorder.participantToken, declare(TRACK_A));
    const feed = await openEvents(server, host.sessionId, listener.participantToken);

    clock.advance(ABANDON_MS - 1);
    expect(await joinAs(server, host, "Early")).toMatchObject({ status: 409, body: { error: "session_full" } });
    clock.advance(1);

    const late = await joinAs(server, host, "Late");
    expect(late).toMatchObject({ status: 201, body: { status: "active" } });
    const view = await hostSees(host);
    const statuses = Object.fromEntries(view.roster.map((entry) => [entry.participantId, entry.status]));
    expect(statuses).toEqual({ "p1-host": "active", [recorder.participantId]: "active", [listener.participantId]: "active", [late.guest.participantId]: "active" });
    expect((await api(server, "GET", route(host.sessionId), { token: ghost.participantToken })).body).toMatchObject({ you: { status: "left" } });

    // nobody else is abandoned: the next joiner finds the house full again
    expect(await joinAs(server, host, "Next")).toMatchObject({ status: 409, body: { error: "session_full" } });
    feed.close();
  });

  it("count from the last visit, not from the join", async () => {
    const clock = manualClock();
    server = await startServer({ RATE_LIMIT: "off" }, undefined, { now: clock.now });
    const host = await createSession(server);
    const guests = [];
    for (const name of ["B", "C", "D"]) guests.push(await seatGuest(host, name));
    clock.advance(ABANDON_MS - 60_000);
    await api(server, "GET", route(host.sessionId), { token: guests[2]!.participantToken }); // D visits
    clock.advance(60_000);
    const joined = await joinAs(server, host, "E");
    expect(joined.status).toBe(201); // B and C are gone, D is not
    const view = await hostSees(host);
    expect(view.roster.map((entry) => entry.participantId)).toEqual(["p1-host", guests[2]!.participantId, joined.guest.participantId]);
  });

  it("never take the host's seat", async () => {
    const clock = manualClock();
    server = await startServer({ RATE_LIMIT: "off" }, undefined, { now: clock.now });
    const host = await createSession(server);
    clock.advance(ABANDON_MS * 100);
    for (const name of ["B", "C", "D"]) await seatGuest(host, name);
    expect(await joinAs(server, host, "E")).toMatchObject({ status: 409, body: { error: "session_full" } });
    expect((await hostSees(host)).roster[0]).toMatchObject({ participantId: "p1-host", status: "active" });
  });

  it("let an admission take the seat, too", async () => {
    const clock = manualClock();
    server = await startServer({ LOBBY_DEFAULT: "off", RATE_LIMIT: "off" }, undefined, { now: clock.now });
    const host = await createSession(server);
    for (const name of ["B", "C", "D"]) await seatGuest(host, name);
    await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { lobby: true } });
    const waiting = (await joinAs(server, host, "W")).guest;
    expect(waiting.status).toBe("waiting");
    expect(await post(route(host.sessionId, `/participants/${waiting.participantId}/admit`), host.participantToken)).toMatchObject({ status: 409 });
    clock.advance(ABANDON_MS);
    expect(await post(route(host.sessionId, `/participants/${waiting.participantId}/admit`), host.participantToken)).toMatchObject({ status: 200, body: { status: "active", seatsUsed: 2 } });
  });
});

describe("rejoin", () => {
  it("is for a known participant who left: a seat if there is one, never for someone removed", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server);
    const bob = await seatGuest(host, "Bob");
    for (const name of ["C", "D"]) await seatGuest(host, name);
    await post(route(host.sessionId, "/leave"), bob.participantToken);
    const taken = await seatGuest(host, "E"); // takes Bob's seat
    expect(await post(route(host.sessionId, "/rejoin"), bob.participantToken)).toMatchObject({ status: 409, body: { error: "session_full" } });
    await post(route(host.sessionId, `/participants/${taken.participantId}/remove`), host.participantToken);
    expect(await post(route(host.sessionId, "/rejoin"), bob.participantToken)).toMatchObject({ status: 200, body: { status: "active", participantId: bob.participantId } });
    expect(await post(route(host.sessionId, "/rejoin"), taken.participantToken)).toMatchObject({ status: 403, body: { error: "removed" } });
  });
});

describe("rejoin and the lobby", () => {
  it("is no way around the lobby: someone who left before being admitted has to join again, and wait again", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const sneaky = (await joinAs(server, host, "Sneaky")).guest;
    expect(await post(route(host.sessionId, "/leave"), sneaky.participantToken)).toMatchObject({ status: 200, body: { status: "left" } });
    expect(await post(route(host.sessionId, "/rejoin"), sneaky.participantToken)).toMatchObject({ status: 403, body: { error: "not_admitted" } });
    expect((await hostSees(host)).seatsUsed).toBe(1);
    expect(await joinAs(server, host, "Sneaky")).toMatchObject({ status: 201, body: { status: "waiting" } });
  });

  it("tells the page whether this participant ever held a seat: the lobby leaver and the denied did not, the removed did", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const view = async (who: { participantToken: string }) => (await api(server, "GET", route(host.sessionId), { token: who.participantToken })).body.you;
    const leaver = (await joinAs(server, host, "Leaver")).guest;
    const denied = (await joinAs(server, host, "Denied")).guest;
    const kicked = (await joinAs(server, host, "Kicked")).guest;
    expect(await view(leaver)).toMatchObject({ status: "waiting", admitted: false });
    await post(route(host.sessionId, "/leave"), leaver.participantToken);
    await post(route(host.sessionId, `/participants/${denied.participantId}/deny`), host.participantToken);
    await post(route(host.sessionId, `/participants/${kicked.participantId}/admit`), host.participantToken);
    await post(route(host.sessionId, `/participants/${kicked.participantId}/remove`), host.participantToken);
    expect(await view(leaver)).toMatchObject({ status: "left", admitted: false });
    expect(await view(denied)).toMatchObject({ status: "removed", admitted: false });
    expect(await view(kicked)).toMatchObject({ status: "removed", admitted: true });
    expect(await view(host)).toMatchObject({ status: "active", admitted: true });
  });

  it("works for somebody the host admitted, who left and comes back", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    await post(route(host.sessionId, `/participants/${bob.participantId}/admit`), host.participantToken);
    await post(route(host.sessionId, "/leave"), bob.participantToken);
    expect(await post(route(host.sessionId, "/rejoin"), bob.participantToken)).toMatchObject({ status: 200, body: { status: "active" } });
  });
});

describe("a removed participant", () => {
  it("still finishes uploading what they recorded and cannot declare new tracks, get a call token or report status", async () => {
    server = await startServer({ ...LIVEKIT_ENV }, undefined, { admin: null });
    const host = await createSession(server);
    const bob = await seatGuest(host, "Bob");
    const sid = host.sessionId;
    expect((await post(route(sid, "/tracks"), bob.participantToken, declare(TRACK_A))).status).toBe(200);
    const feed = await openEvents(server, sid, bob.participantToken);

    const removed = await post(route(sid, `/participants/${bob.participantId}/remove`), host.participantToken);
    expect(removed).toMatchObject({ status: 200, body: { status: "removed", seatsUsed: 1 } });
    expect(await feed.next((event) => event.type === "you" && event.status === "removed")).toEqual({ type: "you", status: "removed" });
    await feed.closed; // the stream is closed after the final `you`

    const refused = [
      await post(route(sid, "/call-token"), bob.participantToken),
      await post(route(sid, "/status"), bob.participantToken, { state: "ready", kinds: ["audio"] }),
      await post(route(sid, "/tracks"), bob.participantToken, declare("11111111-2222-3333-4444-555555555502")),
    ];
    for (const response of refused) expect(response).toMatchObject({ status: 403, body: { error: "removed" } });
    expect(await post(route(sid, "/leave"), bob.participantToken)).toMatchObject({ status: 403, body: { error: "removed" } });

    // what was recorded before is theirs to finish
    const chunk = Buffer.from("abcdef");
    expect((await api(server, "GET", route(sid, `/tracks/${TRACK_A}`), { token: bob.participantToken })).body).toMatchObject({ received: 0, finalized: false });
    expect(await api(server, "PUT", route(sid, `/tracks/${TRACK_A}/data?offset=0`), { token: bob.participantToken, body: chunk, headers: { "x-sha256": sha(chunk) } })).toMatchObject({ status: 200, body: { received: 6 } });
    expect(await post(route(sid, `/tracks/${TRACK_A}/finalize`), bob.participantToken, { totalBytes: 6, chunkCount: 1, endClientMs: START + 1000, endReason: "removed", clockSamples: [], markers: [] })).toMatchObject({ status: 200, body: { finalized: true } });
    expect((await api(server, "GET", route(sid), { token: bob.participantToken })).body).toMatchObject({ you: { status: "removed" } });
    // declaring the track they already declared is a harmless retry
    expect((await post(route(sid, "/tracks"), bob.participantToken, declare(TRACK_A))).status).toBe(200);
  });

  it("keeps their recordings in the manifest with the reason they are gone, and leaves out a leaver who recorded nothing", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server);
    const bob = await seatGuest(host, "Bob");
    const carol = await seatGuest(host, "Carol");
    const dan = await seatGuest(host, "Dan");
    await post(route(host.sessionId, "/tracks"), bob.participantToken, declare(TRACK_A));
    await post(route(host.sessionId, "/tracks"), carol.participantToken, declare("11111111-2222-3333-4444-555555555503"));
    await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken);
    await post(route(host.sessionId, "/leave"), carol.participantToken);
    await post(route(host.sessionId, "/leave"), dan.participantToken);
    const manifest = (await api(server, "GET", route(host.sessionId, "/manifest"), { token: host.participantToken })).body as { participants: { participantId: string; status?: string; tracks: unknown[] }[] };
    expect(manifest.participants.map((p) => [p.participantId, p.status ?? "in", p.tracks.length])).toEqual([
      ["p1-host", "in", 0],
      ["p2-bob", "removed", 1],
      ["p3-carol", "left", 1],
    ]);
  });
});

describe("rosters are built per recipient", () => {
  it("shows the lobby to the host only and nothing to someone who is not in the session", async () => {
    server = await startServer({ LOBBY_DEFAULT: "off" });
    const host = await createSession(server);
    const bob = await seatGuest(host, "Bob");
    await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { lobby: true } });
    const carol = (await joinAs(server, host, "Carol")).guest;
    expect(carol.status).toBe("waiting");

    const names = async (token: string) => {
      const feed = await openEvents(server, host.sessionId, token);
      const first = (await feed.next((event) => event.type === "roster")) as { roster: RosterEntry[] };
      feed.close();
      return first.roster.map((entry) => `${entry.participantId}:${entry.status}`);
    };
    expect(await names(host.participantToken)).toEqual(["p1-host:active", "p2-bob:active", "p3-carol:waiting"]);
    expect(await names(bob.participantToken)).toEqual(["p1-host:active", "p2-bob:active"]);
    expect(await names(carol.participantToken)).toEqual([]);
  });

  it("pushes a roster update to each of them in their own shape when someone joins the lobby", async () => {
    server = await startServer({ LOBBY_DEFAULT: "on" });
    const host = await createSession(server);
    const hostFeed = await openEvents(server, host.sessionId, host.participantToken);
    const waiter = (await joinAs(server, host, "Ann")).guest;
    const update = await hostFeed.next((event) => event.type === "roster" && event.roster.some((entry) => entry.status === "waiting"));
    expect(update).toMatchObject({ roster: [{ participantId: "p1-host" }, { participantId: waiter.participantId, status: "waiting" }] });
    hostFeed.close();
  });
});

describe("old session files", () => {
  it("load with the defaults of the new fields and behave like an open room", async () => {
    server = await startServer();
    const { issueToken } = await import("../../src/server/tokens.js");
    const { SECRET } = await import("./helpers.js");
    const sid = "0123456789abcdef0123";
    const legacy = {
      id: sid,
      createdAtMs: START - 1000,
      endedAtMs: null,
      participants: [{ id: "p1-old", name: "Old Host", host: true, joinedAtMs: START - 1000, userAgent: null, consent: null }],
      tracks: [],
    };
    await server.storage.put(`session/${sid}/session.json`, Buffer.from(JSON.stringify(legacy)));
    const token = issueToken(SECRET, { sid, role: "participant", pid: "p1-old", host: true, exp: Date.now() + 60_000 });
    const view = await api(server, "GET", route(sid), { token });
    expect(view.body).toMatchObject({
      you: { participantId: "p1-old", host: true, status: "active" },
      settings: { lobby: false, locked: false, autoTake: false },
      take: { number: 0, state: "idle", takeId: null },
      seatsUsed: 1,
    });
    const legacyInvite = issueToken(SECRET, { sid, role: "invite", exp: Date.now() + 60_000 });
    expect(await api(server, "POST", route(sid, "/join"), { token: legacyInvite, json: { name: "New" } })).toMatchObject({ status: 403, body: { error: "invite_invalid" } });
    const invite = view.body.renewedInviteToken as string; // the host's visit gives a session from before stored invites its first one
    expect(await api(server, "POST", route(sid, "/join"), { token: invite, json: { name: "New" } })).toMatchObject({ status: 201, body: { status: "active" } });
    expect(await post(route(sid, "/take/start"), token)).toMatchObject({ status: 200, body: { take: { number: 1, state: "recording" } } });
    const manifest = (await api(server, "GET", route(sid, "/manifest"), { token })).body;
    expect(manifest).toMatchObject({ takes: [{ number: 1, endedAtServerMs: null }], participants: [{ participantId: "p1-old" }, { participantId: "p2-new" }] });
  });
});

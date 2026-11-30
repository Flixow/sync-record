import { afterEach, describe, expect, it } from "vitest";
import { normalizeSession, type SessionRecord } from "../../src/server/model.js";
import { STUDIO_IDS, type Manifest, type RosterEntry } from "../../src/shared/protocol.js";
import { api, createSession, joinAs, route, startServer, type Created, type TestServer } from "./helpers.js";

let server: TestServer;
afterEach(async () => {
  await server.close();
});

const view = async (who: { participantToken: string }, sid: string) => (await api(server, "GET", route(sid), { token: who.participantToken })).body as unknown as { roster: RosterEntry[]; settings: { studio: string | null } };
const seatsOf = async (host: Created): Promise<Record<string, number | undefined>> =>
  Object.fromEntries((await view(host, host.sessionId)).roster.map((entry) => [entry.name, entry.seat]));
const post = (path: string, token: string, json: unknown = {}) => api(server, "POST", path, { token, json });

describe("studio seats", () => {
  it("gives seats in join order, refuses a taken one and frees a seat when somebody leaves", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server, "Hanna");
    const bartek = (await joinAs(server, host, "Bartek")).guest;
    const celina = (await joinAs(server, host, "Celina")).guest;
    expect(await seatsOf(host)).toEqual({ Hanna: 0, Bartek: 1, Celina: 2 });

    // Two people never share a seat: a pick of a held seat is refused and changes nothing.
    expect(await post(route(host.sessionId, "/seat"), bartek.participantToken, { seat: 2 })).toMatchObject({ status: 409, body: { error: "seat_taken" } });
    expect((await seatsOf(host)).Bartek).toBe(1);

    // A free seat is taken, and the old one is free for the next person.
    expect(await post(route(host.sessionId, "/seat"), bartek.participantToken, { seat: 4 })).toMatchObject({ status: 200 });
    const dorota = (await joinAs(server, host, "Dorota")).guest;
    expect((await seatsOf(host)).Dorota).toBe(1);

    // A leaver frees the seat at once; the next joiner gets the lowest free one.
    await post(route(host.sessionId, "/leave"), celina.participantToken);
    expect((await seatsOf(host)).Celina).toBeUndefined();
    await post(route(host.sessionId, "/leave"), dorota.participantToken);
    const ewa = (await joinAs(server, host, "Ewa")).guest;
    expect(ewa.participantId).toBeDefined();
    expect((await seatsOf(host)).Ewa).toBe(1);
  });

  it("keeps the choice over a reload and gives a returning person the seat they had when it is free", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server, "Hanna");
    const bartek = (await joinAs(server, host, "Bartek")).guest;
    await post(route(host.sessionId, "/seat"), bartek.participantToken, { seat: 3 });
    // A reload reads the view again: the seat is the collector's, not the page's.
    expect((await view(bartek, host.sessionId)).roster.find((entry) => entry.name === "Bartek")?.seat).toBe(3);

    await post(route(host.sessionId, "/leave"), bartek.participantToken);
    const celina = (await joinAs(server, host, "Celina")).guest;
    expect((await seatsOf(host)).Celina).toBe(1);
    expect(await post(route(host.sessionId, "/rejoin"), bartek.participantToken)).toMatchObject({ status: 200 });
    expect((await seatsOf(host)).Bartek).toBe(3);
    expect(celina.participantId).toBeDefined();
  });

  it("refuses seats that do not exist", async () => {
    server = await startServer();
    const host = await createSession(server);
    for (const seat of [-1, 5, 1.5, "1", null, undefined]) {
      expect((await post(route(host.sessionId, "/seat"), host.participantToken, { seat })).status, JSON.stringify(seat)).toBe(400);
    }
  });
});

describe("the studio setting of a session", () => {
  it("is none at the start, and only the host changes it", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    const host = await createSession(server);
    const guest = (await joinAs(server, host, "Bartek")).guest;
    expect((await view(host, host.sessionId)).settings.studio).toBeNull();

    const patch = (token: string, body: unknown) => api(server, "PATCH", route(host.sessionId, "/settings"), { token, json: body });
    expect((await patch(guest.participantToken, { studio: "loft" })).status).toBe(403);
    expect(await patch(host.participantToken, { studio: "loft" })).toMatchObject({ status: 200, body: { settings: { studio: "loft" } } });
    expect((await view(guest, host.sessionId)).settings.studio).toBe("loft"); // every participant sees it
    expect((await patch(host.participantToken, { autoTake: false })).body).toMatchObject({ settings: { studio: "loft" } }); // a partial patch keeps it
    expect(await patch(host.participantToken, { studio: null })).toMatchObject({ status: 200, body: { settings: { studio: null } } });
    for (const id of STUDIO_IDS) expect((await patch(host.participantToken, { studio: id })).status).toBe(200);
  });

  it("refuses an unknown or malformed studio", async () => {
    server = await startServer();
    const host = await createSession(server);
    for (const studio of ["castle", "", 3, true, {}, ["loft"]]) {
      const answer = await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { studio } });
      expect(answer.status, JSON.stringify(studio)).toBe(400);
    }
    expect((await view(host, host.sessionId)).settings.studio).toBeNull();
  });

  it("reads a session saved before the studio existed as plain tiles, and a stored unknown studio as plain tiles too", () => {
    const old = { id: "s", createdAtMs: 1, endedAtMs: null, tracks: [], participants: [{ id: "p1-a", name: "A", host: true, status: "active" }, { id: "p2-b", name: "B", host: false, status: "active" }], settings: { lobby: false, locked: false, autoTake: false } } as unknown as SessionRecord;
    const normalized = normalizeSession(old);
    expect(normalized.settings.studio).toBeNull();
    expect(normalized.participants.map((participant) => participant.seat)).toEqual([0, 1]); // seats by join order

    const stored = { ...old, settings: { ...old.settings, studio: "castle" } } as unknown as SessionRecord;
    expect(normalizeSession(stored).settings.studio).toBeNull();
  });
});

describe("the studio track in the manifest", () => {
  const START = Date.now();
  const declare = (trackId: string, kind: string, extra: Record<string, unknown> = {}) => ({
    trackId,
    kind,
    mime: kind === "audio" ? "audio/webm;codecs=opus" : "video/webm;codecs=vp9",
    settings: {},
    startClientMs: START,
    startCallClientMs: START - 10,
    offsetMs: 25,
    rttMs: 8,
    clockSamples: [],
    ...extra,
  });
  const CAMERA = "11111111-2222-3333-4444-5555555555a1";
  const STUDIO = "11111111-2222-3333-4444-5555555555a2";

  it("names the studio and the seat of a studio track, beside the raw camera that has neither", async () => {
    server = await startServer();
    const host = await createSession(server);
    const declareTrack = (body: unknown) => api(server, "POST", route(host.sessionId, "/tracks"), { token: host.participantToken, json: body });
    expect((await declareTrack(declare(CAMERA, "camera"))).status).toBe(200);
    expect((await declareTrack(declare(STUDIO, "studio", { studio: { id: "library", seat: 2 } }))).status).toBe(200);
    const manifest = (await api(server, "GET", route(host.sessionId, "/manifest"), { token: host.participantToken })).body as unknown as Manifest;
    const tracks = manifest.participants[0]!.tracks;
    expect(tracks.find((track) => track.kind === "camera")?.studio).toBeUndefined();
    expect(tracks.find((track) => track.kind === "studio")?.studio).toEqual({ id: "library", seat: 2 });
  });

  it("still accepts a session with no studio track, and refuses a studio track without its studio, a camera with one, and a bad studio", async () => {
    server = await startServer();
    const host = await createSession(server);
    const declareTrack = (body: unknown) => api(server, "POST", route(host.sessionId, "/tracks"), { token: host.participantToken, json: body });
    expect((await declareTrack(declare(CAMERA, "camera"))).status).toBe(200);
    expect((await declareTrack(declare(STUDIO, "studio"))).status).toBe(400);
    expect((await declareTrack(declare("11111111-2222-3333-4444-5555555555a3", "camera", { studio: { id: "loft", seat: 0 } }))).status).toBe(400);
    expect((await declareTrack(declare(STUDIO, "studio", { studio: { id: "castle", seat: 0 } }))).status).toBe(400);
    expect((await declareTrack(declare(STUDIO, "studio", { studio: { id: "loft", seat: 7 } }))).status).toBe(400);
    const manifest = (await api(server, "GET", route(host.sessionId, "/manifest"), { token: host.participantToken })).body as unknown as Manifest;
    expect(manifest.participants[0]!.tracks.map((track) => track.kind)).toEqual(["camera"]);
  });
});

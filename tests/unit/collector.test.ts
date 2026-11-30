import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, hasFfmpeg, makeWebm, startServer, type TestServer } from "./helpers.js";

const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

const START_MS = Date.now();

const declare = (trackId: string, kind = "audio") => ({
  trackId,
  kind,
  mime: "audio/webm;codecs=opus",
  settings: { sampleRate: 48000 },
  startClientMs: START_MS,
  startCallClientMs: START_MS - 10,
  offsetMs: 25,
  rttMs: 8,
  clockSamples: [{ atClientMs: START_MS - 1000, offsetMs: 24, rttMs: 10 }],
});

const finalizeBody = (totalBytes: number) => ({
  totalBytes,
  chunkCount: 3,
  endClientMs: START_MS + 5000,
  endReason: "stopped",
  clockSamples: [],
  markers: [{ id: "start-beep-1", kind: "start-beep", atClientMs: START_MS + 100, outputLatencyMs: 12 }],
});

let server: TestServer;
beforeEach(async () => {
  server = await startServer();
});
afterEach(async () => {
  await server.close();
});

async function session() {
  const created = await api(server, "POST", "/api/sessions", { json: { name: "Alex Żółć" } });
  expect(created.status).toBe(201);
  return created.body as { sessionId: string; participantId: string; participantToken: string; inviteToken: string };
}

describe("sessions and access", () => {
  it("creates a session whose host joins as the first participant", async () => {
    const host = await session();
    expect(host.participantId).toBe("p1-alex-zolc");
    const view = await api(server, "GET", `/api/sessions/${host.sessionId}`, { token: host.participantToken });
    expect(view.body).toMatchObject({ ended: false, maxParticipants: 4 });
  });

  it("replaces control and line-separator characters in names so they cannot break subtitle files", async () => {
    const created = await api(server, "POST", "/api/sessions", { json: { name: "Bob\n\n1\n00:00:00,000 --> 00:00:01,000\u202e" } });
    expect(created.status).toBe(201);
    const view = await api(server, "GET", `/api/sessions/${created.body.sessionId}`, { token: created.body.participantToken as string });
    expect((view.body.roster as { name: string }[])[0]?.name).toBe("Bob 1 00:00:00,000 --> 00:00:01,000");
    expect((await api(server, "POST", "/api/sessions", { json: { name: "\n\u200b " } })).status).toBe(400);
  });

  it("refuses a track whose start lies far outside the session, which would stretch the whole timeline", async () => {
    const host = await session();
    const declareAt = (startClientMs: number, trackId: string) =>
      api(server, "POST", `/api/sessions/${host.sessionId}/tracks`, { token: host.participantToken, json: { ...declare(trackId), startClientMs } });
    expect((await declareAt(1e12 * 30, "11111111-2222-3333-4444-555555555551")).status).toBe(400);
    expect((await declareAt(START_MS - 3 * 24 * 3_600_000, "11111111-2222-3333-4444-555555555552")).status).toBe(400);
    expect((await declareAt(START_MS - 3_600_000, "11111111-2222-3333-4444-555555555553")).status).toBe(200);
  });

  it("renews the caller's token on every visit and keeps the host role", async () => {
    const host = await session();
    const view = await api(server, "GET", `/api/sessions/${host.sessionId}`, { token: host.participantToken });
    const renewed = view.body.renewedToken as string;
    expect(renewed).toBeTruthy();
    const manifest = await api(server, "GET", `/api/sessions/${host.sessionId}/manifest`, { token: renewed });
    expect(manifest.status).toBe(200); // the renewed token is still a host token
  });

  it("lets an invite join, refuses the fifth participant and keeps invite and participant roles apart", async () => {
    const host = await session();
    for (const name of ["B", "C", "D"]) {
      const joined = await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.inviteToken, json: { name } });
      expect(joined.status).toBe(201);
    }
    const fifth = await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.inviteToken, json: { name: "E" } });
    expect(fifth.status).toBe(409);
    expect(fifth.body.error).toBe("session_full");

    // a participant token cannot invite, an invite token cannot read the session
    expect((await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.participantToken, json: { name: "x" } })).status).toBe(403);
    expect((await api(server, "GET", `/api/sessions/${host.sessionId}`, { token: host.inviteToken })).status).toBe(403);
    expect((await api(server, "GET", `/api/sessions/${host.sessionId}`)).status).toBe(401);
  });

  it("issues a host claim link that works once, only for the host, and is not a participant token", async () => {
    const host = await session();
    const guest = (await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.inviteToken, json: { name: "B" } })).body as { participantToken: string };
    expect((await api(server, "POST", `/api/sessions/${host.sessionId}/claim-links`, { token: guest.participantToken, json: {} })).status).toBe(403);

    const issued = await api(server, "POST", `/api/sessions/${host.sessionId}/claim-links`, { token: host.participantToken, json: {} });
    expect(issued.status).toBe(201);
    const claimToken = issued.body.claimToken as string;
    expect((issued.body.expiresAtMs as number) - Date.now()).toBeLessThanOrEqual(5 * 60_000);

    expect((await api(server, "GET", `/api/sessions/${host.sessionId}`, { token: claimToken })).status).toBe(403);
    const redeemed = await api(server, "POST", `/api/sessions/${host.sessionId}/claim`, { token: claimToken, json: {} });
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({ participantId: host.participantId, name: "Alex Żółć" });
    const manifest = await api(server, "GET", `/api/sessions/${host.sessionId}/manifest`, { token: redeemed.body.participantToken as string });
    expect(manifest.status).toBe(200);

    const again = await api(server, "POST", `/api/sessions/${host.sessionId}/claim`, { token: claimToken, json: {} });
    expect(again.status).toBe(403);
    expect(again.body.error).toBe("claim_used");
    expect((await api(server, "POST", `/api/sessions/${host.sessionId}/claim`, { token: host.participantToken, json: {} })).status).toBe(403);
  });

  it("refuses a claim link after it expired and one issued for another session", async () => {
    await server.close();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      server = await startServer();
      const host = await session();
      const other = await session();
      const issued = (await api(server, "POST", `/api/sessions/${host.sessionId}/claim-links`, { token: host.participantToken, json: {} })).body.claimToken as string;
      expect((await api(server, "POST", `/api/sessions/${other.sessionId}/claim`, { token: issued, json: {} })).status).toBe(403);
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1000);
      expect((await api(server, "POST", `/api/sessions/${host.sessionId}/claim`, { token: issued, json: {} })).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the host's invite link valid: the host's visit renews the invite token, a guest's visit does not", async () => {
    await server.close();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      server = await startServer({ INVITE_TTL_HOURS: "1" });
      const host = await session();
      vi.advanceTimersByTime(50 * 60_000);
      const view = await api(server, "GET", `/api/sessions/${host.sessionId}`, { token: host.participantToken });
      const renewedInvite = view.body.renewedInviteToken as string;
      expect(renewedInvite).toBeTruthy();
      vi.advanceTimersByTime(20 * 60_000); // the first invite is now past its hour, the renewed one is not
      expect((await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.inviteToken, json: { name: "Late" } })).status).toBe(401);
      const joined = await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: renewedInvite, json: { name: "Guest" } });
      expect(joined.status).toBe(201);
      const guestView = await api(server, "GET", `/api/sessions/${host.sessionId}`, { token: joined.body.participantToken as string });
      expect(guestView.body.renewedInviteToken).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restricts host actions to the host", async () => {
    const host = await session();
    const guest = (await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.inviteToken, json: { name: "Guest" } })).body as { participantToken: string };
    expect((await api(server, "POST", `/api/sessions/${host.sessionId}/end`, { token: guest.participantToken, json: {} })).status).toBe(403);
    expect((await api(server, "POST", `/api/sessions/${host.sessionId}/markers`, { token: guest.participantToken, json: {} })).status).toBe(403);
    expect((await api(server, "POST", `/api/sessions/${host.sessionId}/markers`, { token: host.participantToken, json: {} })).status).toBe(201);
  });

  it("gates session creation on SESSION_CREATE_KEY when configured", async () => {
    await server.close();
    server = await startServer({ SESSION_CREATE_KEY: "open-sesame" });
    expect((await api(server, "POST", "/api/sessions", { json: { name: "A" } })).status).toBe(403);
    expect((await api(server, "POST", "/api/sessions", { json: { name: "A", createKey: "wrong" } })).status).toBe(403);
    expect((await api(server, "POST", "/api/sessions", { json: { name: "A", createKey: "open-sesame" } })).status).toBe(201);
    expect((await api(server, "GET", "/api/config")).body.createKeyRequired).toBe(true);
  });

  it("answers the clock handshake with ordered server times", async () => {
    const host = await session();
    const clock = await api(server, "POST", `/api/sessions/${host.sessionId}/clock`, { token: host.participantToken });
    const { serverRecvMs, serverSendMs } = clock.body as { serverRecvMs: number; serverSendMs: number };
    expect(serverSendMs).toBeGreaterThanOrEqual(serverRecvMs);
    expect(Math.abs(serverRecvMs - Date.now())).toBeLessThan(5000);
  });
});

describe("clock in the manifest", () => {
  it("falls back to the best later sample when the handshake before the start could not run", async () => {
    const host = await session();
    const base = `/api/sessions/${host.sessionId}`;
    const trackId = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
    await api(server, "POST", `${base}/tracks`, {
      token: host.participantToken,
      json: { ...declare(trackId), offsetMs: 0, rttMs: 1e9, clockSamples: [{ atClientMs: 1_000_500, offsetMs: 31, rttMs: 12 }] },
    });
    const manifest = (await api(server, "GET", `${base}/manifest`, { token: host.participantToken })).body as {
      participants: { tracks: { startClientMs: number; startServerMsEstimated: number; clock: { offsetMs: number; uncertaintyMs: number | null } }[] }[];
    };
    const [item] = manifest.participants[0]?.tracks ?? [];
    expect(item?.clock.offsetMs).toBe(31);
    expect(item?.clock.uncertaintyMs).toBe(6);
    expect(item?.startServerMsEstimated).toBe((item?.startClientMs ?? 0) + 31);
  });

  it("reports an unknown uncertainty when no usable sample exists", async () => {
    const host = await session();
    const base = `/api/sessions/${host.sessionId}`;
    const trackId = "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee";
    await api(server, "POST", `${base}/tracks`, { token: host.participantToken, json: { ...declare(trackId), offsetMs: 0, rttMs: 1e9, clockSamples: [] } });
    const manifest = (await api(server, "GET", `${base}/manifest`, { token: host.participantToken })).body as {
      participants: { tracks: { clock: { uncertaintyMs: number | null } }[] }[];
    };
    expect(manifest.participants[0]?.tracks[0]?.clock.uncertaintyMs).toBeNull();
  });

  it("keeps every screen share of a take as its own numbered segment, with the other tracks unaffected", async () => {
    const host = await session();
    const base = `/api/sessions/${host.sessionId}`;
    const declareAt = (trackId: string, kind: string, atMs: number) =>
      api(server, "POST", `${base}/tracks`, { token: host.participantToken, json: { ...declare(trackId, kind), startClientMs: START_MS + atMs, startCallClientMs: START_MS + atMs - 10 } });
    // the take starts with the microphone and the first share; the screen is stopped, shared again later and again
    expect((await declareAt("aaaaaaaa-0000-4000-8000-000000000001", "audio", 0)).status).toBe(200);
    expect((await declareAt("aaaaaaaa-0000-4000-8000-000000000002", "screen", 0)).status).toBe(200);
    expect((await declareAt("aaaaaaaa-0000-4000-8000-000000000003", "screen", 60_000)).status).toBe(200);
    expect((await declareAt("aaaaaaaa-0000-4000-8000-000000000004", "screen", 180_000)).status).toBe(200);
    const manifest = (await api(server, "GET", `${base}/manifest`, { token: host.participantToken })).body as {
      participants: { tracks: { trackId: string; kind: string; segment: number; startServerMsEstimated: number }[] }[];
    };
    const tracks = manifest.participants[0]?.tracks ?? [];
    expect(tracks.map((item) => `${item.kind}:${item.segment}`)).toEqual(["audio:1", "screen:1", "screen:2", "screen:3"]);
    const screens = tracks.filter((item) => item.kind === "screen");
    expect(screens[1]?.startServerMsEstimated).toBe((screens[0]?.startServerMsEstimated ?? 0) + 60_000);
    expect(screens[2]?.startServerMsEstimated).toBe((screens[0]?.startServerMsEstimated ?? 0) + 180_000);
  });
});

describe("a microphone that is recorded again in the same take", () => {
  it("numbers the segments, keeps the true gap between them, and explains the short track in the manifest alone", async () => {
    const host = await session();
    const base = `/api/sessions/${host.sessionId}`;
    const declareAt = (trackId: string, kind: string, atMs: number, startedBy: string) =>
      api(server, "POST", `${base}/tracks`, { token: host.participantToken, json: { ...declare(trackId, kind), startClientMs: START_MS + atMs, startCallClientMs: START_MS + atMs - 10, startedBy } });
    // the take: microphone and camera from the start; the microphone track ends at 60 s and is recorded again at 125 s
    expect((await declareAt("bbbbbbbb-0000-4000-8000-000000000001", "audio", 0, "take")).status).toBe(200);
    expect((await declareAt("bbbbbbbb-0000-4000-8000-000000000002", "camera", 0, "take")).status).toBe(200);
    expect((await declareAt("bbbbbbbb-0000-4000-8000-000000000003", "audio", 125_000, "recovery")).status).toBe(200);
    const events = [
      { id: "e1", atClientMs: START_MS + 60_000, offsetMs: 25, event: "lost", trigger: "trackEnded" },
      { id: "e2", atClientMs: START_MS + 60_500, offsetMs: 25, event: "reacquire", trigger: "trackEnded", attempt: 1, device: "same", result: "failed", error: "NotReadableError" },
      { id: "e3", atClientMs: START_MS + 124_900, offsetMs: 25, event: "reacquire", trigger: "trackEnded", attempt: 2, device: "default", result: "ok" },
    ];
    expect((await api(server, "POST", `${base}/capture-events`, { token: host.participantToken, json: { events } })).status).toBe(204);
    // a repeated report of the same events changes nothing
    expect((await api(server, "POST", `${base}/capture-events`, { token: host.participantToken, json: { events } })).status).toBe(204);

    const manifest = (await api(server, "GET", `${base}/manifest`, { token: host.participantToken })).body as {
      participants: { joinedAtServerMs: number; tracks: { kind: string; segment: number; startedBy?: string; startServerMsEstimated: number }[]; capture?: { event: string; attempt?: number; result?: string; atServerMsEstimated: number }[] }[];
    };
    const [participant] = manifest.participants;
    const microphones = participant?.tracks.filter((item) => item.kind === "audio") ?? [];
    expect(microphones.map((item) => [item.segment, item.startedBy])).toEqual([[1, "take"], [2, "recovery"]]);
    expect((microphones[1]?.startServerMsEstimated ?? 0) - (microphones[0]?.startServerMsEstimated ?? 0)).toBe(125_000); // the gap is not closed
    expect(participant?.joinedAtServerMs).toBeGreaterThan(0);
    expect(participant?.capture?.map((item) => [item.event, item.attempt ?? null, item.result ?? null])).toEqual([["lost", null, null], ["reacquire", 1, "failed"], ["reacquire", 2, "ok"]]);
    expect(participant?.capture?.[0]?.atServerMsEstimated).toBe(START_MS + 60_000 + 25);
  });

  it("keeps the take of each track, the last sample beside the wall end, the lobby admission and every kind of capture event", async () => {
    const host = await session();
    const base = `/api/sessions/${host.sessionId}`;
    const media = makeWebm(2);
    const trackId = "cccccccc-0000-4000-8000-000000000001";
    await api(server, "POST", `${base}/tracks`, { token: host.participantToken, json: { ...declare(trackId), startedBy: "take", take: 2 } });
    const sent = await api(server, "PUT", `${base}/tracks/${trackId}/data?offset=0`, { token: host.participantToken, body: media, headers: { "x-sha256": sha(media) } });
    expect((sent.body as { received: number }).received).toBe(media.length);
    // the device delivered until START + 3 s; the browser fired "ended" at START + 15 s
    const finalized = await api(server, "POST", `${base}/tracks/${trackId}/finalize`, {
      token: host.participantToken,
      json: { ...finalizeBody(media.length), endClientMs: START_MS + 15_000, lastSampleClientMs: START_MS + 3000, endReason: "stalled" },
    });
    expect(finalized.status).toBe(200);
    const events = [
      { id: "p1", atClientMs: START_MS + 10, offsetMs: 25, event: "permission", result: "ok" },
      { id: "p2", atClientMs: START_MS + 20, offsetMs: 25, event: "autoStart", decision: "wait", missing: ["mic"] },
      { id: "p3", atClientMs: START_MS + 30, offsetMs: 25, event: "trackMute" },
      { id: "p4", atClientMs: START_MS + 40, offsetMs: 25, event: "trackUnmute" },
      { id: "p5", atClientMs: START_MS + 50, offsetMs: 25, event: "deviceChange", microphones: 2 },
      { id: "p6", atClientMs: START_MS + 60, offsetMs: 25, event: "stalled" },
    ];
    expect((await api(server, "POST", `${base}/capture-events`, { token: host.participantToken, json: { events } })).status).toBe(204);
    const manifest = (await api(server, "GET", `${base}/manifest`, { token: host.participantToken })).body as {
      participants: { tracks: { take?: number; endClientMs: number; lastSampleClientMs?: number; endReason: string }[]; capture?: { event: string; decision?: string; missing?: string[]; microphones?: number }[] }[];
    };
    const [participant] = manifest.participants;
    expect(participant?.tracks[0]).toMatchObject({ take: 2, endClientMs: START_MS + 15_000, lastSampleClientMs: START_MS + 3000, endReason: "stalled" });
    expect(participant?.capture?.map((item) => item.event)).toEqual(["permission", "autoStart", "trackMute", "trackUnmute", "deviceChange", "stalled"]);
    expect(participant?.capture?.[1]).toMatchObject({ decision: "wait", missing: ["mic"] });
    expect(participant?.capture?.[4]).toMatchObject({ microphones: 2 });
  });

  it("records when the host let a guest in from the lobby", async () => {
    const host = await session();
    const base = `/api/sessions/${host.sessionId}`;
    expect((await api(server, "PATCH", `${base}/settings`, { token: host.participantToken, json: { lobby: true } })).status).toBe(200);
    const guest = (await api(server, "POST", `${base}/join`, { token: host.inviteToken, json: { name: "Bea" } })).body as { participantId: string; participantToken: string };
    expect((await api(server, "POST", `${base}/participants/${guest.participantId}/admit`, { token: host.participantToken })).status).toBe(200);
    await api(server, "POST", `${base}/tracks`, { token: guest.participantToken, json: declare("dddddddd-0000-4000-8000-000000000001") });
    const manifest = (await api(server, "GET", `${base}/manifest`, { token: host.participantToken })).body as { participants: { displayName: string; joinedAtServerMs: number; admittedAtServerMs?: number }[] };
    const bea = manifest.participants.find((item) => item.displayName === "Bea");
    expect(bea?.admittedAtServerMs).toBeGreaterThanOrEqual(bea?.joinedAtServerMs ?? Number.POSITIVE_INFINITY);
  });

  it("refuses a capture event that is not one", async () => {
    const host = await session();
    const post = (event: object) => api(server, "POST", `/api/sessions/${host.sessionId}/capture-events`, { token: host.participantToken, json: { events: [event] } });
    expect((await post({ id: "x", atClientMs: 1, offsetMs: 0, event: "reacquire", trigger: "whatever" })).status).toBe(400);
    expect((await post({ id: "x", atClientMs: 1, offsetMs: 0, event: "reacquire", trigger: "trackEnded", result: "maybe" })).status).toBe(400);
  });
});

describe("chunk intake with resume", () => {
  async function track() {
    const host = await session();
    const trackId = "11111111-2222-3333-4444-555555555555";
    const url = `/api/sessions/${host.sessionId}/tracks/${trackId}`;
    expect((await api(server, "POST", `/api/sessions/${host.sessionId}/tracks`, { token: host.participantToken, json: declare(trackId) })).status).toBe(200);
    const put = (offset: number, body: Buffer, digest = sha(body)) =>
      api(server, "PUT", `${url}/data?offset=${offset}`, { token: host.participantToken, body, headers: { "x-sha256": digest } });
    return { host, trackId, url, put };
  }

  it("appends in order and answers with the new byte count", async () => {
    const { put } = await track();
    expect((await put(0, Buffer.from("HEADER"))).body).toEqual({ received: 6 });
    expect((await put(6, Buffer.from("-chunk2"))).body).toEqual({ received: 13 });
  });

  it("refuses a gap and tells the client where to resume, so a lost header or middle chunk is never skipped", async () => {
    const { put } = await track();
    await put(0, Buffer.from("HEADER"));
    const gap = await put(20, Buffer.from("late"));
    expect(gap.status).toBe(409);
    expect(gap.body).toEqual({ error: "offset_gap", received: 6 });
  });

  it("treats a repeated or overlapping upload as a safe retry", async () => {
    const { put, host, url } = await track();
    await put(0, Buffer.from("HEADER"));
    expect((await put(0, Buffer.from("HEADER"))).body).toEqual({ received: 6 }); // exact repeat
    expect((await put(3, Buffer.from("DERmore"))).body).toEqual({ received: 10 }); // overlap trimmed
    const state = await api(server, "GET", url, { token: host.participantToken });
    expect(state.body).toMatchObject({ received: 10, finalized: false });
  });

  it("rejects a body whose digest does not match", async () => {
    const { put } = await track();
    const bad = await put(0, Buffer.from("HEADER"), sha(Buffer.from("other")));
    expect(bad.status).toBe(422);
    expect((await put(0, Buffer.from("HEADER"))).body).toEqual({ received: 6 });
  });

  it("keeps the byte count across a collector restart", async () => {
    const { put, host, trackId } = await track();
    await put(0, Buffer.from("HEADER"));
    await put(6, Buffer.from("-more"));
    const dir = server.dir;
    await server.close();
    // same storage directory, fresh process state
    const { createApp } = await import("../../src/server/app.js");
    const { LocalStorage } = await import("../../src/server/storage/local.js");
    const { testConfig } = await import("./helpers.js");
    const config = testConfig(dir);
    const app = createApp(config, new LocalStorage(config.localDir));
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const state = await fetch(`${base}/api/sessions/${host.sessionId}/tracks/${trackId}`, { headers: { authorization: `Bearer ${host.participantToken}` } });
      expect(await state.json()).toMatchObject({ received: 11, finalized: false });
    } finally {
      app.collector.close();
      app.server.closeAllConnections();
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
    }
    server = await startServer(); // so afterEach has something to close
  });

  it("stores highlight markers flagged during recording and refuses unknown marker kinds", async () => {
    const { put, host, url } = await track();
    await put(0, Buffer.from("HEADER"));
    const finalize = (kind: string) =>
      api(server, "POST", `${url}/finalize`, {
        token: host.participantToken,
        json: { ...finalizeBody(6), markers: [{ id: "h-1", kind, atClientMs: 1_002_000, outputLatencyMs: null }] },
      });
    expect((await finalize("applause")).status).toBe(400);
    expect((await finalize("highlight")).status).toBe(200);
    const manifest = await api(server, "GET", `/api/sessions/${host.sessionId}/manifest`, { token: host.participantToken });
    const tracks = (manifest.body as { participants: { tracks: { markers: { kind: string; atServerMsEstimated: number }[] }[] }[] }).participants[0]?.tracks;
    expect(tracks?.[0]?.markers[0]).toMatchObject({ kind: "highlight", atServerMsEstimated: 1_002_025 });
  });

  it("does not let one participant touch another's track", async () => {
    const { host, url, trackId } = await track();
    const guest = (await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.inviteToken, json: { name: "Guest" } })).body as { participantToken: string };
    const body = Buffer.from("x");
    const attempt = await api(server, "PUT", `${url}/data?offset=0`, { token: guest.participantToken, body, headers: { "x-sha256": sha(body) } });
    expect(attempt.status).toBe(403);
    expect(trackId).toBeTruthy();
  });

  it("refuses to finalize while bytes are missing", async () => {
    const { put, host, trackId } = await track();
    await put(0, Buffer.from("HEADER"));
    const early = await api(server, "POST", `/api/sessions/${host.sessionId}/tracks/${trackId}/finalize`, { token: host.participantToken, json: finalizeBody(50) });
    expect(early.status).toBe(409);
    expect(early.body).toEqual({ error: "incomplete", received: 6 });
  });
});

describe.skipIf(!hasFfmpeg())("end of session", () => {
  it("remuxes each finalized track with ffmpeg -c copy and writes the manifest", async () => {
    const host = await session();
    const media = makeWebm(3);
    const trackId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const base = `/api/sessions/${host.sessionId}`;
    await api(server, "POST", `${base}/tracks`, { token: host.participantToken, json: declare(trackId) });

    // three uneven chunks, like timeslices: only the first holds the WebM header
    const cut = [0, Math.floor(media.length / 3) + 7, Math.floor((2 * media.length) / 3) - 5, media.length];
    let offset = 0;
    for (let i = 0; i < 3; i += 1) {
      const piece = media.subarray(cut[i], cut[i + 1]);
      const response = await api(server, "PUT", `${base}/tracks/${trackId}/data?offset=${offset}`, { token: host.participantToken, body: piece, headers: { "x-sha256": sha(piece) } });
      offset = (response.body as { received: number }).received;
    }
    expect(offset).toBe(media.length);
    expect((await api(server, "POST", `${base}/tracks/${trackId}/finalize`, { token: host.participantToken, json: finalizeBody(media.length) })).status).toBe(200);

    const ended = await api(server, "POST", `${base}/end`, { token: host.participantToken, json: {} });
    expect(ended.status).toBe(200);
    await server.app.collector.idle();

    const manifest = JSON.parse((await server.storage.get(`session/${host.sessionId}/manifest.json`))?.toString("utf8") ?? "{}") as {
      schemaVersion: number;
      endedAtServerMs: number;
      participants: { participantId: string; consent: unknown; tracks: { file: string; status: string; durationSec: number; startServerMsEstimated: number; startClientMs: number; markers: unknown[] }[] }[];
    };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.endedAtServerMs).toBeGreaterThan(0);
    const [participant] = manifest.participants;
    const [item] = participant?.tracks ?? [];
    expect(item).toMatchObject({ file: "audio.webm", status: "ok" });
    expect(item?.durationSec).toBeGreaterThan(2.5);
    expect(item?.startServerMsEstimated).toBe((item?.startClientMs ?? 0) + 25);
    expect(item?.markers).toHaveLength(1);

    const output = await server.storage.get(`session/${host.sessionId}/${participant?.participantId}/audio.webm`);
    expect(output && output.length > 0).toBe(true);
    expect(output?.subarray(0, 4).toString("hex")).toBe("1a45dfa3"); // EBML header
  });

  it("with force, finalizes a track whose owner never came back and processes what arrived", async () => {
    const host = await session();
    const media = makeWebm(2);
    const trackId = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
    const base = `/api/sessions/${host.sessionId}`;
    await api(server, "POST", `${base}/tracks`, { token: host.participantToken, json: declare(trackId) });
    const body = media.subarray(0, Math.floor(media.length * 0.8));
    await api(server, "PUT", `${base}/tracks/${trackId}/data?offset=0`, { token: host.participantToken, body, headers: { "x-sha256": sha(body) } });

    const plain = await api(server, "POST", `${base}/end`, { token: host.participantToken, json: {} });
    expect((plain.body as { participants: { tracks: { status: string }[] }[] }).participants[0]?.tracks[0]?.status).toBe("receiving");

    await api(server, "POST", `${base}/end`, { token: host.participantToken, json: { force: true } });
    await server.app.collector.idle();
    const manifest = (await api(server, "GET", `${base}/manifest`, { token: host.participantToken })).body as { participants: { tracks: { status: string; endReason: string }[] }[] };
    expect(manifest.participants[0]?.tracks[0]).toMatchObject({ status: "ok", endReason: "forced" });
  });

  it("accepts no new track after the session ended", async () => {
    const host = await session();
    await api(server, "POST", `/api/sessions/${host.sessionId}/end`, { token: host.participantToken, json: {} });
    const late = await api(server, "POST", `/api/sessions/${host.sessionId}/tracks`, { token: host.participantToken, json: declare("cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee") });
    expect(late.status).toBe(409);
  });
});

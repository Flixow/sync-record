import { afterEach, describe, expect, it, vi } from "vitest";
import { api, createSession, joinAs, LIVEKIT_ENV, manualClock, route, startServer, type TestServer } from "./helpers.js";

let server: TestServer;
afterEach(async () => {
  await server.close();
});

const lock = (sid: string, token: string) => api(server, "PATCH", route(sid, "/settings"), { token, json: { locked: true } });
const callToken = (sid: string, token: string) => api(server, "POST", route(sid, "/call-token"), { token, json: {} });
const createAs = (headers: Record<string, string> = {}) => api(server, "POST", "/api/sessions", { json: { name: "H" }, headers });

describe("rate limits over HTTP", () => {
  it("allows 10 joins a minute per address; the 11th is 429 with Retry-After, and the window slides", async () => {
    const clock = manualClock();
    server = await startServer({}, undefined, { now: clock.now });
    const host = await createSession(server);
    await lock(host.sessionId, host.participantToken); // every join is refused (and counted), so no seats are used up
    for (let i = 0; i < 10; i += 1) expect(await joinAs(server, host, `G${i}`)).toMatchObject({ status: 409, body: { error: "session_locked" } });

    const limited = await fetch(server.base + route(host.sessionId, "/join"), { method: "POST", headers: { authorization: `Bearer ${host.inviteToken}`, "content-type": "application/json" }, body: JSON.stringify({ name: "G" }) });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.json()).toMatchObject({ error: "rate_limited", retryAfterSeconds: 60 });

    clock.advance(60_000);
    expect(await joinAs(server, host, "Again")).toMatchObject({ status: 409, body: { error: "session_locked" } });
  });

  it("limits a session across addresses: 30 joins in 10 minutes, and another session is not affected", async () => {
    server = await startServer({ TRUST_PROXY: "on" }, undefined, { now: manualClock().now });
    const host = await createSession(server);
    const other = await createSession(server, "Other");
    await lock(host.sessionId, host.participantToken);
    for (let i = 0; i < 30; i += 1) expect((await joinAs(server, host, `G${i}`, { "x-forwarded-for": `198.51.100.${i}` })).status).toBe(409);
    expect((await joinAs(server, host, "G30", { "x-forwarded-for": "198.51.100.200" })).status).toBe(429);
    expect((await joinAs(server, other, "Fine", { "x-forwarded-for": "198.51.100.200" })).status).toBe(201);
  });

  it("believes X-Forwarded-For only with TRUST_PROXY=on", async () => {
    server = await startServer({}, undefined, { now: manualClock().now });
    const host = await createSession(server);
    await lock(host.sessionId, host.participantToken);
    for (let i = 0; i < 10; i += 1) await joinAs(server, host, `G${i}`, { "x-forwarded-for": `198.51.100.${i}` });
    // a different forged address does not buy a fresh allowance
    expect((await joinAs(server, host, "G10", { "x-forwarded-for": "203.0.113.77" })).status).toBe(429);
    await server.close();

    server = await startServer({ TRUST_PROXY: "on" }, undefined, { now: manualClock().now });
    const trusted = await createSession(server);
    await lock(trusted.sessionId, trusted.participantToken);
    for (let i = 0; i < 10; i += 1) await joinAs(server, trusted, `G${i}`, { "x-forwarded-for": "198.51.100.1, 10.0.0.1" });
    expect((await joinAs(server, trusted, "G10", { "x-forwarded-for": "198.51.100.1" })).status).toBe(429); // same left-most address
    expect((await joinAs(server, trusted, "G11", { "x-forwarded-for": "198.51.100.2" })).status).toBe(409); // another address
  });

  it("allows 10 sessions an hour per address", async () => {
    const clock = manualClock();
    server = await startServer({ TRUST_PROXY: "on" }, undefined, { now: clock.now });
    for (let i = 0; i < 10; i += 1) expect((await createAs({ "x-forwarded-for": "198.51.100.5" })).status).toBe(201);
    const limited = await createAs({ "x-forwarded-for": "198.51.100.5" });
    expect(limited).toMatchObject({ status: 429, body: { error: "rate_limited", retryAfterSeconds: 3600 } });
    expect((await createAs({ "x-forwarded-for": "198.51.100.6" })).status).toBe(201);
    clock.advance(3_600_000);
    expect((await createAs({ "x-forwarded-for": "198.51.100.5" })).status).toBe(201);
  });

  it("allows 30 call tokens a minute per participant", async () => {
    const clock = manualClock();
    server = await startServer({ ...LIVEKIT_ENV }, undefined, { now: clock.now });
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    for (let i = 0; i < 30; i += 1) expect((await callToken(host.sessionId, host.participantToken)).status).toBe(200);
    expect(await callToken(host.sessionId, host.participantToken)).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect((await callToken(host.sessionId, bob.participantToken)).status).toBe(200); // someone else is not limited by the host's use
    clock.advance(60_000);
    expect((await callToken(host.sessionId, host.participantToken)).status).toBe(200);
  });

  it("does nothing when RATE_LIMIT=off", async () => {
    server = await startServer({ RATE_LIMIT: "off" });
    for (let i = 0; i < 15; i += 1) expect((await createAs()).status).toBe(201);
  });
});

describe("invite and participant tokens have their own lifetimes", () => {
  it("expires an invite after INVITE_TTL_HOURS (7 days by default) while the participant token lives for TOKEN_TTL_HOURS (3 days)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      server = await startServer();
      const host = await createSession(server);
      vi.advanceTimersByTime(71 * 3_600_000);
      expect((await joinAs(server, host, "InTime")).status).toBe(201);
      expect((await api(server, "GET", route(host.sessionId), { token: host.participantToken })).status).toBe(200); // still valid up to 72 h
      vi.advanceTimersByTime(2 * 3_600_000); // 73 h: the participant token is gone, the link sent on day one still works
      expect((await api(server, "GET", route(host.sessionId), { token: host.participantToken })).status).toBe(401);
      expect((await joinAs(server, host, "DayThree")).status).toBe(201);
      vi.advanceTimersByTime(94 * 3_600_000); // 167 h
      expect((await joinAs(server, host, "LastDay")).status).toBe(201);
      vi.advanceTimersByTime(2 * 3_600_000); // 169 h
      expect((await joinAs(server, host, "TooLate")).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes both lifetimes from the environment", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      server = await startServer({ INVITE_TTL_HOURS: "2", TOKEN_TTL_HOURS: "5" });
      const host = await createSession(server);
      vi.advanceTimersByTime(3 * 3_600_000);
      expect((await joinAs(server, host, "Late")).status).toBe(401);
      expect((await api(server, "GET", route(host.sessionId), { token: host.participantToken })).status).toBe(200);
      vi.advanceTimersByTime(3 * 3_600_000);
      expect((await api(server, "GET", route(host.sessionId), { token: host.participantToken })).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { issueToken, verifyToken } from "../../src/server/tokens.js";
import { api, createSession, joinAs, route, SECRET, startServer, type TestServer } from "./helpers.js";

let server: TestServer;
afterEach(async () => {
  await server.close();
});

const claimsOf = (token: string) => verifyToken(SECRET, token)!;

describe("token lifetime cap", () => {
  it("never renews a participant token past the absolute cap from first issue", async () => {
    server = await startServer({ TOKEN_TTL_HOURS: "72", TOKEN_MAX_LIFETIME_HOURS: "100" });
    const host = await createSession(server);
    const first = claimsOf(host.participantToken);
    const view = await api(server, "GET", route(host.sessionId), { token: host.participantToken });
    expect(view.status).toBe(200);
    const renewed = claimsOf(view.body.renewedToken as string);
    // Cap = first issue + 100 h; a renewal right now would otherwise be now + 72 h, so both are below the cap.
    expect(renewed.exp).toBeLessThanOrEqual(first.exp - 72 * 3_600_000 + 100 * 3_600_000 + 1000);

    // Simulate a participant whose bounded lifetime started 99 h ago: the renewed token ends at the cap, 1 h from now, not in 72 h.
    const record = server.app.collector["sessions"].get(host.sessionId)!.record;
    const hostRecord = record.participants[0]!;
    hostRecord.tokenSinceMs = Date.now() - 99 * 3_600_000;
    const capped = await api(server, "GET", route(host.sessionId), { token: host.participantToken });
    const cappedExp = claimsOf(capped.body.renewedToken as string).exp;
    expect(cappedExp).toBeLessThanOrEqual(hostRecord.tokenSinceMs + 100 * 3_600_000);
    expect(cappedExp - Date.now()).toBeLessThan(2 * 3_600_000);
  });

  it("does not move the invite link's end when the host's view renews it", async () => {
    server = await startServer();
    const host = await createSession(server);
    const view = await api(server, "GET", route(host.sessionId), { token: host.participantToken });
    expect(claimsOf(view.body.renewedInviteToken as string).exp).toBe(claimsOf(host.inviteToken).exp);
  });
});

describe("token in the URL", () => {
  it("accepts the participant token as a query parameter only on the event stream", async () => {
    server = await startServer();
    const host = await createSession(server);
    const query = `?token=${encodeURIComponent(host.participantToken)}`;
    expect((await fetch(`${server.base}${route(host.sessionId)}${query}`)).status).toBe(401);
    expect((await fetch(`${server.base}${route(host.sessionId, "/manifest")}${query}`)).status).toBe(401);
    const events = new AbortController();
    const stream = await fetch(`${server.base}${route(host.sessionId, "/events")}${query}`, { signal: events.signal });
    expect(stream.status).toBe(200);
    events.abort();
  });

  it("ends a participant's media token when the host revokes the participant", async () => {
    server = await startServer();
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    const media = await api(server, "POST", route(host.sessionId, "/media-token"), { token: bob.participantToken, json: {} });
    expect(media.status).toBe(201);
    expect(claimsOf(media.body.mediaToken as string)).toMatchObject({ role: "media", pid: bob.participantId, gen: 0 });
    await api(server, "POST", route(host.sessionId, `/participants/${bob.participantId}/revoke`), { token: host.participantToken, json: {} });
    expect((await api(server, "POST", route(host.sessionId, "/media-token"), { token: bob.participantToken, json: {} })).status).toBe(401);
  });
});

describe("participant revocation", () => {
  it("refuses every token of a participant the host revoked, while the others keep working", async () => {
    server = await startServer();
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    const carol = (await joinAs(server, host, "Carol")).guest;
    expect((await api(server, "GET", route(host.sessionId), { token: bob.participantToken })).status).toBe(200);

    const revoked = await api(server, "POST", route(host.sessionId, `/participants/${bob.participantId}/revoke`), { token: host.participantToken, json: {} });
    expect(revoked).toMatchObject({ status: 200, body: { participantId: bob.participantId, status: "removed" } });

    expect(await api(server, "GET", route(host.sessionId), { token: bob.participantToken })).toMatchObject({ status: 401, body: { error: "token_revoked" } });
    expect((await api(server, "GET", route(host.sessionId), { token: carol.participantToken })).status).toBe(200);
  });

  it("refuses a well-signed token whose generation is not the participant's current one", async () => {
    server = await startServer();
    const host = await createSession(server);
    const stale = issueToken(SECRET, { ...claimsOf(host.participantToken), gen: 7 });
    expect(await api(server, "GET", route(host.sessionId), { token: stale })).toMatchObject({ status: 401, body: { error: "token_revoked" } });
  });

  it("only the host may revoke, and never the host", async () => {
    server = await startServer();
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    expect((await api(server, "POST", route(host.sessionId, `/participants/${host.participantId}/revoke`), { token: bob.participantToken, json: {} })).status).toBe(403);
    expect((await api(server, "POST", route(host.sessionId, `/participants/${host.participantId}/revoke`), { token: host.participantToken, json: {} })).status).toBe(409);
  });
});

describe("server-side invites", () => {
  it("refuses a join once the invite is used up", async () => {
    server = await startServer({ INVITE_MAX_USES: "2" });
    const host = await createSession(server);
    expect((await joinAs(server, host, "Bob")).status).toBe(201);
    expect((await joinAs(server, host, "Carol")).status).toBe(201);
    expect(await joinAs(server, host, "Dan")).toMatchObject({ status: 403, body: { error: "invite_used_up" } });
  });

  it("refuses a revoked invite, and the host's new link works", async () => {
    server = await startServer();
    const host = await createSession(server);
    const rotated = await api(server, "POST", route(host.sessionId, "/invite/revoke"), { token: host.participantToken, json: {} });
    expect(rotated.status).toBe(200);
    expect(await joinAs(server, host, "Bob")).toMatchObject({ status: 403, body: { error: "invite_revoked" } });
    expect((await api(server, "GET", route(host.sessionId, "/join-info"), { token: host.inviteToken })).status).toBe(403);
    const fresh = { ...host, inviteToken: rotated.body.inviteToken as string };
    expect((await joinAs(server, fresh, "Bob")).status).toBe(201);
  });

  it("refuses an invite token without a server-side invite id", async () => {
    server = await startServer();
    const host = await createSession(server);
    const legacy = issueToken(SECRET, { sid: host.sessionId, role: "invite", exp: Date.now() + 3_600_000 });
    expect(await joinAs(server, { ...host, inviteToken: legacy }, "Bob")).toMatchObject({ status: 403, body: { error: "invite_invalid" } });
  });

  it("only the host may revoke the invite", async () => {
    server = await startServer();
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    expect((await api(server, "POST", route(host.sessionId, "/invite/revoke"), { token: bob.participantToken, json: {} })).status).toBe(403);
  });
});

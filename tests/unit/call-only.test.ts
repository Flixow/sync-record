import { afterEach, describe, expect, it } from "vitest";
import type { RosterEntry } from "../../src/shared/protocol.js";
import { api, createSession, joinAs, openEvents, route, startServer, type TestServer } from "./helpers.js";

let server: TestServer;
afterEach(async () => {
  await server.close();
});

async function setup() {
  server = await startServer();
  const host = await createSession(server);
  const bob = (await joinAs(server, host, "Bob")).guest;
  const status = (json: unknown) => api(server, "POST", route(host.sessionId, "/status"), { token: bob.participantToken, json });
  const hostRoster = async (): Promise<RosterEntry[]> =>
    ((await api(server, "GET", route(host.sessionId), { token: host.participantToken })).body as unknown as { roster: RosterEntry[] }).roster;
  const entry = async () => (await hostRoster()).find((e) => e.participantId === bob.participantId)!;
  return { host, bob, status, entry };
}

describe("call-only marker", () => {
  it("shows in the host roster and the roster event, and a normal status clears it", async () => {
    const { host, status, entry } = await setup();
    const feed = await openEvents(server, host.sessionId, host.participantToken);
    expect((await status({ state: "idle", kinds: [], callOnly: true })).status).toBe(204);
    const event = await feed.next((e) => e.type === "roster" && e.roster.some((r) => r.callOnly === true));
    expect(event.type === "roster" && event.roster.find((r) => r.callOnly)).toMatchObject({ state: "idle", callOnly: true });
    expect(await entry()).toMatchObject({ state: "idle", kinds: [], callOnly: true });

    expect((await status({ state: "ready", kinds: ["audio"] })).status).toBe(204);
    const cleared = await entry();
    expect(cleared.state).toBe("ready");
    expect("callOnly" in cleared).toBe(false);
  });

  it("rejects a non-boolean value and a call-only participant that records", async () => {
    const { status } = await setup();
    expect(await status({ state: "idle", kinds: [], callOnly: "yes" })).toMatchObject({ status: 400, body: { error: "invalid_field", field: "callOnly" } });
    expect(await status({ state: "recording", kinds: [], callOnly: true })).toMatchObject({ status: 400, body: { error: "invalid_field", field: "callOnly" } });
    expect(await status({ state: "idle", kinds: ["audio"], callOnly: true })).toMatchObject({ status: 400, body: { error: "invalid_field", field: "callOnly" } });
  });

  it("leaves the key out for a normal participant", async () => {
    const { entry } = await setup();
    expect("callOnly" in (await entry())).toBe(false);
  });
});

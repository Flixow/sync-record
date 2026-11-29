import { afterEach, describe, expect, it } from "vitest";
import type { Manifest, TakeView } from "../../src/shared/protocol.js";
import { api, createSession, joinAs, manualClock, openEvents, route, startServer, type TestServer } from "./helpers.js";

let server: TestServer;
afterEach(async () => {
  await server.close();
});

const start = (sid: string, token: string) => api(server, "POST", route(sid, "/take/start"), { token, json: {} });
const stop = (sid: string, token: string) => api(server, "POST", route(sid, "/take/stop"), { token, json: {} });
const takeOf = (response: { body: Record<string, unknown> }) => response.body.take as TakeView;

describe("host controlled takes over HTTP", () => {
  it("runs idle -> recording -> idle with the error codes of the contract", async () => {
    const clock = manualClock(1_700_000_000_000);
    server = await startServer({}, undefined, { now: clock.now });
    const host = await createSession(server);
    const sid = host.sessionId;

    expect(await stop(sid, host.participantToken)).toMatchObject({ status: 409, body: { error: "no_take" } });
    const started = await start(sid, host.participantToken);
    expect(started.status).toBe(200);
    expect(takeOf(started)).toEqual({ number: 1, state: "recording", takeId: "take-1", startedAtServerMs: clock.now(), endedAtServerMs: null });
    expect(await start(sid, host.participantToken)).toMatchObject({ status: 409, body: { error: "take_running" } });

    clock.advance(65_000);
    const stopped = await stop(sid, host.participantToken);
    expect(takeOf(stopped)).toEqual({ number: 1, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: clock.now() });
    expect(await stop(sid, host.participantToken)).toMatchObject({ status: 409, body: { error: "no_take" } });

    clock.advance(1000);
    expect(takeOf(await start(sid, host.participantToken))).toMatchObject({ number: 2, state: "recording", takeId: "take-2" });
    const view = await api(server, "GET", route(sid), { token: host.participantToken });
    expect(view.body.take).toMatchObject({ number: 2, state: "recording", endedAtServerMs: 1_700_000_065_000 });
  });

  it("is persisted with the session and appears in the manifest, running or finished", async () => {
    const clock = manualClock(1_700_000_000_000);
    server = await startServer({}, undefined, { now: clock.now });
    const host = await createSession(server);
    const sid = host.sessionId;
    await start(sid, host.participantToken);
    clock.advance(10_000);
    await stop(sid, host.participantToken);
    clock.advance(5000);
    await start(sid, host.participantToken);

    const stored = JSON.parse((await server.storage.get(`session/${sid}/session.json`))!.toString("utf8")) as { takes: unknown[] };
    expect(stored.takes).toEqual([
      { number: 1, startedAtMs: 1_700_000_000_000, endedAtMs: 1_700_000_010_000 },
      { number: 2, startedAtMs: 1_700_000_015_000, endedAtMs: null },
    ]);
    const manifest = (await api(server, "GET", route(sid, "/manifest"), { token: host.participantToken })).body as unknown as Manifest;
    expect(manifest.takes).toEqual([
      { number: 1, startedAtServerMs: 1_700_000_000_000, endedAtServerMs: 1_700_000_010_000 },
      { number: 2, startedAtServerMs: 1_700_000_015_000, endedAtServerMs: null },
    ]);
  });

  it("tells every participant in the session on each change, the people in the lobby nothing", async () => {
    server = await startServer({ LOBBY_DEFAULT: "off" });
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    await api(server, "PATCH", route(host.sessionId, "/settings"), { token: host.participantToken, json: { lobby: true } });
    const waiting = (await joinAs(server, host, "Wendy")).guest;
    const bobFeed = await openEvents(server, host.sessionId, bob.participantToken);
    const wendyFeed = await openEvents(server, host.sessionId, waiting.participantToken);

    await start(host.sessionId, host.participantToken);
    await stop(host.sessionId, host.participantToken);
    const idle = await bobFeed.next((event) => event.type === "take" && event.take.state === "idle" && event.take.number === 1);
    expect(idle).toMatchObject({ take: { endedAtServerMs: expect.any(Number) } });
    expect(bobFeed.events.filter((event) => event.type === "take").map((event) => (event.type === "take" ? event.take.state : ""))).toEqual(["idle", "recording", "idle"]); // the first is the state on subscribing
    expect(wendyFeed.events.filter((event) => event.type === "take")).toHaveLength(1); // only the state on subscribing
    bobFeed.close();
    wendyFeed.close();
  });

  it("ends with the session: the take closes at the instant of the end, everyone hears it before `ended`, and nothing starts or stops afterwards", async () => {
    const clock = manualClock(1_700_000_000_000);
    server = await startServer({}, undefined, { now: clock.now });
    const host = await createSession(server);
    const bob = (await joinAs(server, host, "Bob")).guest;
    const feed = await openEvents(server, host.sessionId, bob.participantToken);
    await start(host.sessionId, host.participantToken);
    expect(server.app.collector.liveTakeCount()).toBe(1);

    clock.advance(30_000);
    const ended = await api(server, "POST", route(host.sessionId, "/end"), { token: host.participantToken, json: {} });
    const manifest = ended.body as unknown as Manifest;
    expect(manifest.endedAtServerMs).toBe(1_700_000_030_000);
    expect(manifest.takes).toEqual([{ number: 1, startedAtServerMs: 1_700_000_000_000, endedAtServerMs: 1_700_000_030_000 }]);
    expect(server.app.collector.liveTakeCount()).toBe(0);

    await feed.next((event) => event.type === "ended");
    const order = feed.events.map((event) => event.type).filter((type) => type === "take" || type === "ended");
    expect(order.slice(-2)).toEqual(["take", "ended"]);
    expect(feed.events.findLast((event) => event.type === "take")).toMatchObject({ take: { state: "idle", endedAtServerMs: 1_700_000_030_000 } });

    expect(await stop(host.sessionId, host.participantToken)).toMatchObject({ status: 409, body: { error: "session_ended" } });
    expect(await start(host.sessionId, host.participantToken)).toMatchObject({ status: 409, body: { error: "session_ended" } });
    // a repeated end changes nothing
    const again = (await api(server, "POST", route(host.sessionId, "/end"), { token: host.participantToken, json: {} })).body as unknown as Manifest;
    expect(again.takes).toEqual(manifest.takes);
    feed.close();
  });

  it("counts sessions with a running take for the post-production hold", async () => {
    server = await startServer();
    const a = await createSession(server, "A");
    const b = await createSession(server, "B");
    expect(server.app.collector.liveTakeCount()).toBe(0);
    await start(a.sessionId, a.participantToken);
    await start(b.sessionId, b.participantToken);
    expect(server.app.collector.liveTakeCount()).toBe(2);
    await stop(a.sessionId, a.participantToken);
    expect(server.app.collector.liveTakeCount()).toBe(1);
  });
});

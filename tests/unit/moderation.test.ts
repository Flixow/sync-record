import { afterEach, describe, expect, it, vi } from "vitest";
import { SWEEP_INTERVAL_MS } from "../../src/server/collector.js";
import { api, createSession, FakeCallAdmin, joinAs, LIVEKIT_ENV, manualClock, route, startServer, type Created, type TestServer } from "./helpers.js";

let server: TestServer;
afterEach(async () => {
  vi.useRealTimers();
  await server.close();
});

const post = (path: string, token: string) => api(server, "POST", path, { token, json: {} });

async function roomOf(admin: FakeCallAdmin, options: { now?: () => number } = {}) {
  server = await startServer({ ...LIVEKIT_ENV, RATE_LIMIT: "off" }, undefined, { admin, ...options });
  const host = await createSession(server);
  return host;
}

async function guest(host: Created, name: string) {
  return (await joinAs(server, host, name)).guest;
}

describe("mute", () => {
  it("is 503 call_disabled when the session has no call", async () => {
    server = await startServer();
    const host = await createSession(server);
    const bob = await guest(host, "Bob");
    expect(await post(route(host.sessionId, `/participants/${bob.participantId}/mute`), host.participantToken)).toMatchObject({ status: 503, body: { error: "call_disabled" } });
    expect(await post(route(host.sessionId, "/participants/mute-all"), host.participantToken)).toMatchObject({ status: 503, body: { error: "call_disabled" } });
  });

  it("mutes one participant's live microphone, answers with who was muted, and does nothing for a microphone that is already muted or absent", async () => {
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin);
    const [bob, carol, dan] = [await guest(host, "Bob"), await guest(host, "Carol"), await guest(host, "Dan")];
    admin.present.set(bob.participantId, "live").set(carol.participantId, "none"); // Dan has not joined the call
    const mute = (pid: string) => post(route(host.sessionId, `/participants/${pid}/mute`), host.participantToken);

    expect(await mute(bob.participantId)).toMatchObject({ status: 200, body: { muted: [bob.participantId] } });
    expect(admin.present.get(bob.participantId)).toBe("muted");
    expect(admin.calls).toEqual([`mute sr-${host.sessionId} ${bob.participantId}`]);
    // The host is told why nothing happened: the person is not in the conversation, or their microphone is not live.
    expect((await mute(carol.participantId)).body).toEqual({ muted: [], skipped: "mic_off" });
    expect((await mute(bob.participantId)).body).toEqual({ muted: [], skipped: "mic_off" }); // muted a moment ago
    expect((await mute(dan.participantId)).body).toEqual({ muted: [], skipped: "not_in_call" });
  });

  it("never mutes the host, an unknown id, or someone who is not in the session", async () => {
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin);
    const bob = await guest(host, "Bob");
    await post(route(host.sessionId, "/leave"), bob.participantToken);
    const mute = (pid: string) => post(route(host.sessionId, `/participants/${pid}/mute`), host.participantToken);
    expect(await mute(host.participantId)).toMatchObject({ status: 409, body: { error: "cannot_target_host" } });
    expect(await mute(bob.participantId)).toMatchObject({ status: 409, body: { error: "not_active" } });
    expect(await mute("p42-nobody")).toMatchObject({ status: 404, body: { error: "participant_not_found" } });
    expect(admin.calls).toEqual([]);
  });

  it("mute-all mutes every live non-host microphone and leaves the host, the muted and people who are not in the call alone", async () => {
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin);
    const [bob, carol, dan] = [await guest(host, "Bob"), await guest(host, "Carol"), await guest(host, "Dan")];
    admin.present.set(host.participantId, "live").set(bob.participantId, "live").set(carol.participantId, "muted"); // Dan has not joined the call
    admin.present.set("p9-stranger", "live"); // in the room but not in the session: not ours to mute
    const result = await post(route(host.sessionId, "/participants/mute-all"), host.participantToken);
    expect(result).toMatchObject({ status: 200, body: { muted: [bob.participantId] } });
    expect(admin.present.get(host.participantId)).toBe("live");
    expect(admin.present.get("p9-stranger")).toBe("live");
    expect(admin.present.get(dan.participantId)).toBeUndefined();
  });

  it("answers 502 call_unavailable when the media server fails, and says what was muted before it did", async () => {
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin);
    const bob = await guest(host, "Bob");
    admin.failing = true;
    expect(await post(route(host.sessionId, `/participants/${bob.participantId}/mute`), host.participantToken)).toMatchObject({ status: 502, body: { error: "call_unavailable" } });
    expect(await post(route(host.sessionId, "/participants/mute-all"), host.participantToken)).toMatchObject({ status: 502, body: { error: "call_unavailable", muted: [] } });
  });
});

describe("remove", () => {
  it("frees the seat, removes the person from the call room and tells nobody else's identity to go", async () => {
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin);
    const bob = await guest(host, "Bob");
    const carol = await guest(host, "Carol");
    admin.present.set(bob.participantId, "live").set(carol.participantId, "live");
    const removed = await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken);
    expect(removed).toMatchObject({ status: 200, body: { participantId: bob.participantId, status: "removed", seatsUsed: 2 } });
    expect([...admin.present.keys()]).toEqual([carol.participantId]);
    expect(admin.calls).toEqual([`remove sr-${host.sessionId} ${bob.participantId}`]);
    // removing twice is harmless and asks the media server again (a retry)
    expect((await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken)).status).toBe(200);
  });

  it("never blocks on the media server: a failure still removes and frees the seat, and the sweep finishes the job", async () => {
    const clock = manualClock();
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin, { now: clock.now });
    const bob = await guest(host, "Bob");
    admin.present.set(bob.participantId, "live");
    admin.failing = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const removed = await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    expect(removed).toMatchObject({ status: 200, body: { status: "removed", seatsUsed: 1 } });
    expect(admin.present.has(bob.participantId)).toBe(true); // still connected to the call

    admin.failing = false;
    await server.app.collector.sweepRemoved();
    expect(admin.present.has(bob.participantId)).toBe(false);
  });

  it("refuses to remove the host and answers 404 for an unknown person", async () => {
    const host = await roomOf(new FakeCallAdmin());
    expect(await post(route(host.sessionId, `/participants/${host.participantId}/remove`), host.participantToken)).toMatchObject({ status: 409, body: { error: "cannot_target_host" } });
    expect(await post(route(host.sessionId, "/participants/p77-ghost/remove"), host.participantToken)).toMatchObject({ status: 404 });
  });

  it("does not call the media server for a person who only waited in the lobby", async () => {
    const admin = new FakeCallAdmin();
    server = await startServer({ ...LIVEKIT_ENV, LOBBY_DEFAULT: "on" }, undefined, { admin });
    const host = await createSession(server);
    const waiting = await guest(host, "Wendy");
    expect(await post(route(host.sessionId, `/participants/${waiting.participantId}/remove`), host.participantToken)).toMatchObject({ status: 200, body: { status: "removed" } });
    expect(admin.calls).toEqual([]);
  });
});

describe("the enforcement sweep", () => {
  it("removes a removed identity that reconnected with a cached token, and only that one, while the token could still be valid", async () => {
    const clock = manualClock();
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin, { now: clock.now });
    const [bob, carol] = [await guest(host, "Bob"), await guest(host, "Carol")];
    await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken);

    admin.present.set(bob.participantId, "live").set(carol.participantId, "live"); // Bob comes back with the token he cached
    clock.advance(119_000); // the call token (120 s) could still be good
    await server.app.collector.sweepRemoved();
    expect([...admin.present.keys()]).toEqual([carol.participantId]);
  });

  it("stops looking once no removal is younger than a call token, and does not look at all when nobody was removed", async () => {
    const clock = manualClock();
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin, { now: clock.now });
    const bob = await guest(host, "Bob");
    await server.app.collector.sweepRemoved();
    expect(admin.calls).toEqual([]); // nobody removed: no polling

    await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken);
    admin.calls.length = 0;
    clock.advance(120_000); // a token issued before the removal has expired by now
    admin.present.set(bob.participantId, "live"); // whoever this is, a new token needs the collector, which refuses
    await server.app.collector.sweepRemoved();
    expect(admin.calls).toEqual([]);
  });

  it("runs every 5 seconds only while a removal is recent, and its timer is gone after the window and on close", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const clock = manualClock();
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin, { now: clock.now });
    const baseline = vi.getTimerCount(); // the heartbeat of the event streams
    const bob = await guest(host, "Bob");
    expect(vi.getTimerCount()).toBe(baseline);

    await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken);
    expect(vi.getTimerCount()).toBe(baseline + 1);
    admin.calls.length = 0;
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    expect(admin.calls).toEqual([`list sr-${host.sessionId}`]);

    clock.advance(121_000);
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(baseline); // the window is over: the timer stopped itself

    await post(route(host.sessionId, `/participants/${(await guest(host, "Carol")).participantId}/remove`), host.participantToken);
    expect(vi.getTimerCount()).toBe(baseline + 1);
    server.app.collector.close();
    expect(vi.getTimerCount()).toBe(0); // heartbeat and sweep are both cleared
  });

  it("survives a media server that is down: it logs, keeps the window and tries again", async () => {
    const clock = manualClock();
    const admin = new FakeCallAdmin();
    const host = await roomOf(admin, { now: clock.now });
    const bob = await guest(host, "Bob");
    await post(route(host.sessionId, `/participants/${bob.participantId}/remove`), host.participantToken);
    admin.present.set(bob.participantId, "live");
    admin.failing = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await server.app.collector.sweepRemoved();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    admin.failing = false;
    await server.app.collector.sweepRemoved();
    expect(admin.present.has(bob.participantId)).toBe(false);
  });
});

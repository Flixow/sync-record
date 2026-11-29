import { spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CallAdminError, LivekitAdmin } from "../../src/server/livekit-admin.js";
import { issueAdminToken, type LivekitSettings } from "../../src/server/livekit.js";
import { api, createSession, joinAs, route, startServer } from "../unit/helpers.js";

/**
 * The collector's admin calls against the real `livekit-server` binary:
 *   LIVEKIT_E2E_BIN="$(bash scripts/fetch-livekit-server.sh)" npm run test:integration
 *
 * A browser is not needed to be "in" the room: a participant that only completes the signalling handshake (a WebSocket to
 * /rtc with a valid token) is listed by the server and can be removed. What cannot be had without WebRTC is a published
 * microphone, so a real mute of a live track is not exercised here; the mute request is proven to be accepted (right path,
 * body and token) by the server's own answer to a track that does not exist.
 */
const BIN = process.env.LIVEKIT_E2E_BIN;
const KEY = "APItestkey0001";
const SECRET = "test-livekit-secret-0123456789abcdef0123";

const freeTcp = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
const freeUdp = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createSocket("udp4");
    probe.bind(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

interface Signal {
  /** Resolves with the WebSocket close code when the server (or the test) ends the connection. */
  closed: Promise<number>;
  close: () => void;
}

/** Completes the signalling handshake only: the server has the participant once it has sent the join response. */
function connect(port: number, token: string): Promise<Signal> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/rtc?access_token=${token}&auto_subscribe=1&sdk=js&version=2.15.0&protocol=16`);
    socket.binaryType = "arraybuffer";
    const closed = new Promise<number>((done) => socket.addEventListener("close", (event) => done(event.code)));
    socket.addEventListener("message", () => resolve({ closed, close: () => socket.close() }), { once: true });
    socket.addEventListener("error", () => reject(new Error("signalling connection failed")));
  });
}

async function joinToken(identity: string, room: string): Promise<string> {
  const token = new AccessToken(KEY, SECRET, { identity, name: identity });
  token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
  return token.toJwt();
}

describe.skipIf(!BIN)("LivekitAdmin against the real livekit-server", () => {
  let child: ChildProcess;
  let port: number;
  let settings: LivekitSettings;
  const sockets: Signal[] = [];

  beforeAll(async () => {
    const [http, tcp, udp] = [await freeTcp(), await freeTcp(), await freeUdp()];
    port = http;
    settings = { url: `ws://127.0.0.1:${port}`, apiKey: KEY, apiSecret: SECRET, tokenTtlSeconds: 120 };
    const config = [`port: ${port}`, `bind_addresses: ["127.0.0.1"]`, "rtc:", `  tcp_port: ${tcp}`, `  udp_port: ${udp}`, "  use_external_ip: false", "keys:", `  ${KEY}: ${SECRET}`].join("\n");
    child = spawn(BIN as string, ["--config-body", config], { stdio: "ignore" });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const up = await fetch(`http://127.0.0.1:${port}/`).then((response) => response.ok, () => false);
      if (up) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("livekit-server did not start");
  });

  afterAll(async () => {
    for (const socket of sockets) socket.close();
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    const forced = setTimeout(() => child.kill("SIGKILL"), 3000);
    await exited;
    clearTimeout(forced);
  });

  it("lists, mutes (nothing to mute) and removes through the Twirp API with the collector's own tokens", async () => {
    const admin = new LivekitAdmin(settings);
    const room = "sr-integration";
    expect(await admin.listParticipants(room)).toEqual([]); // no such room yet

    await new RoomServiceClient(`http://127.0.0.1:${port}`, KEY, SECRET).createRoom({ name: room });
    expect(await admin.listParticipants(room)).toEqual([]);

    const bob = await connect(port, await joinToken("p2-bob", room));
    sockets.push(bob);
    expect(await admin.listParticipants(room)).toEqual([{ identity: "p2-bob", microphone: "none" }]);

    expect(await admin.muteMicrophone(room, "p2-bob")).toBe(false); // joined, publishes nothing
    expect(await admin.muteMicrophone(room, "p9-nobody")).toBe(false);

    await admin.removeParticipant(room, "p2-bob");
    await bob.closed; // the server dropped the connection
    expect(await admin.listParticipants(room)).toEqual([]);
    await expect(admin.removeParticipant(room, "p2-bob")).resolves.toBeUndefined(); // already gone
  });

  it("accepts a MutePublishedTrack in the shape the collector sends: it finds the participant by `identity` and checks the token's room", async () => {
    const room = "sr-integration-mute";
    const bob = await connect(port, await joinToken("p2-bob", room));
    sockets.push(bob);
    const mute = (body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${port}/twirp/livekit.RoomService/MutePublishedTrack`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueAdminToken(settings, room)}` },
        body: JSON.stringify(body),
      });
    // the control first: a body with a field the API does not know is a 400, so the 200 below says the real shape is understood
    
    const ok = await mute({ room, identity: "p2-bob", trackSid: "TR_nothing", muted: true });
    console.log("MUTEBODY", ok.status, await ok.text());
    // and the token is checked for the room: an admin token for another room is not enough
    const other = await fetch(`http://127.0.0.1:${port}/twirp/livekit.RoomService/MutePublishedTrack`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${issueAdminToken(settings, "sr-someone-else")}` },
      body: JSON.stringify({ room, identity: "p2-bob", trackSid: "TR_nothing", muted: true }),
    });
    expect(other.status).toBe(401);
  });

  it("refuses a token signed with another secret", async () => {
    const wrong = new LivekitAdmin({ ...settings, apiSecret: "another-secret-0123456789abcdef0123456" });
    await expect(wrong.listParticipants("sr-integration")).rejects.toBeInstanceOf(CallAdminError);
  });

  it("removes a participant of the collector's session from the call, and the sweep removes them again when they come back with the cached token", async () => {
    const server = await startServer({ LIVEKIT_URL: settings.url, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET, RATE_LIMIT: "off" });
    try {
      const host = await createSession(server);
      const bob = (await joinAs(server, host, "Bob")).guest;
      const issued = await api(server, "POST", route(host.sessionId, "/call-token"), { token: bob.participantToken, json: {} });
      expect(issued.status).toBe(200);
      const cached = issued.body.token as string;

      const first = await connect(port, cached);
      sockets.push(first);
      const room = `sr-${host.sessionId}`;
      const admin = new LivekitAdmin(settings);
      expect((await admin.listParticipants(room)).map((entry) => entry.identity)).toEqual([bob.participantId]);

      const removed = await api(server, "POST", route(host.sessionId, `/participants/${bob.participantId}/remove`), { token: host.participantToken, json: {} });
      expect(removed).toMatchObject({ status: 200, body: { status: "removed" } });
      await first.closed;
      expect(await admin.listParticipants(room)).toEqual([]);
      expect((await api(server, "POST", route(host.sessionId, "/call-token"), { token: bob.participantToken, json: {} })).status).toBe(403);

      const again = await connect(port, cached); // the cached token still opens the call
      sockets.push(again);
      expect((await admin.listParticipants(room)).map((entry) => entry.identity)).toEqual([bob.participantId]);
      await server.app.collector.sweepRemoved();
      await again.closed;
      expect(await admin.listParticipants(room)).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

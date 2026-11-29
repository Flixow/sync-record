import { createServer, type IncomingMessage, type Server } from "node:http";
import { TokenVerifier, type VideoGrant } from "livekit-server-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CallAdminError, LivekitAdmin } from "../../src/server/livekit-admin.js";
import type { LivekitSettings } from "../../src/server/livekit.js";

const KEY = "APItestkey0001";
const SECRET = "test-livekit-secret-0123456789abcdef0123";

interface Seen {
  path: string;
  body: Record<string, unknown>;
  grant: VideoGrant | undefined;
  /** Why the JWT was refused (the oracle is livekit-server-sdk's own verifier), or null. */
  tokenError: string | null;
  exp: number | undefined;
}

type Reply = { status: number; body: unknown } | "hang";

/** A stand-in for LiveKit's room service: verifies the bearer token with the real SDK and answers from a script. */
let media: Server;
let origin: string;
let seen: Seen[];
let script: (method: string, body: Record<string, unknown>) => Reply;

beforeEach(async () => {
  seen = [];
  script = () => ({ status: 200, body: {} });
  media = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req as IncomingMessage) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      let grant: VideoGrant | undefined;
      let exp: number | undefined;
      let tokenError: string | null = null;
      try {
        const claims = await new TokenVerifier(KEY, SECRET).verify(token);
        grant = claims.video;
        exp = claims.exp;
      } catch (error) {
        tokenError = error instanceof Error ? error.message : "invalid";
      }
      const path = req.url ?? "";
      seen.push({ path, body, grant, tokenError, exp });
      if (tokenError) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ code: "unauthenticated", msg: tokenError }));
        return;
      }
      const reply = script(path.slice(path.lastIndexOf("/") + 1), body);
      if (reply === "hang") return;
      res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
    })();
  });
  await new Promise<void>((resolve) => media.listen(0, "127.0.0.1", resolve));
  const address = media.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  origin = `ws://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  media.closeAllConnections();
  await new Promise<void>((resolve) => media.close(() => resolve()));
});

const settings = (overrides: Partial<LivekitSettings> = {}): LivekitSettings => ({ url: origin, apiKey: KEY, apiSecret: SECRET, tokenTtlSeconds: 120, ...overrides });
const mic = (sid: string, muted: boolean) => ({ sid, type: "AUDIO", source: "MICROPHONE", muted });
const camera = { sid: "TR_cam", type: "VIDEO", source: "CAMERA", muted: false };

describe("LivekitAdmin request shapes", () => {
  it("lists a room's participants over Twirp JSON with a roomAdmin token for that room, and reads microphone states", async () => {
    script = () => ({
      status: 200,
      body: {
        participants: [
          { identity: "p1-host", tracks: [mic("TR_a", false)] },
          { identity: "p2-bob", tracks: [mic("TR_b", true), camera] },
          { identity: "p3-cam", tracks: [camera] },
          { identity: "p4-numbers", tracks: [{ sid: "TR_n", type: 0, source: 2, muted: false }] }, // enums as numbers
          { identity: "p5-nothing" },
        ],
      },
    });
    const participants = await new LivekitAdmin(settings()).listParticipants("sr-abc");
    expect(participants).toEqual([
      { identity: "p1-host", microphone: "live" },
      { identity: "p2-bob", microphone: "muted" },
      { identity: "p3-cam", microphone: "none" },
      { identity: "p4-numbers", microphone: "live" },
      { identity: "p5-nothing", microphone: "none" },
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: "/twirp/livekit.RoomService/ListParticipants", body: { room: "sr-abc" }, tokenError: null });
    expect(seen[0]?.grant).toMatchObject({ room: "sr-abc", roomAdmin: true });
  });

  it("mutes only the live microphone tracks of the one participant: GetParticipant, then MutePublishedTrack per track", async () => {
    script = (method) =>
      method === "GetParticipant" ? { status: 200, body: { identity: "p2-bob", tracks: [mic("TR_live", false), mic("TR_done", true), camera] } } : { status: 200, body: { track: {} } };
    expect(await new LivekitAdmin(settings()).muteMicrophone("sr-abc", "p2-bob")).toBe(true);
    expect(seen.map((entry) => [entry.path.split("/").pop(), entry.body])).toEqual([
      ["GetParticipant", { room: "sr-abc", identity: "p2-bob" }],
      ["MutePublishedTrack", { room: "sr-abc", identity: "p2-bob", trackSid: "TR_live", muted: true }],
    ]);
    expect(seen.every((entry) => entry.tokenError === null && entry.grant?.roomAdmin === true && entry.grant.room === "sr-abc")).toBe(true);
  });

  it("does not mute when there is no live microphone: false and no MutePublishedTrack", async () => {
    script = () => ({ status: 200, body: { identity: "p2-bob", tracks: [mic("TR_done", true), camera] } });
    expect(await new LivekitAdmin(settings()).muteMicrophone("sr-abc", "p2-bob")).toBe(false);
    expect(seen.map((entry) => entry.path.split("/").pop())).toEqual(["GetParticipant"]);
  });

  it("removes a participant by room and identity", async () => {
    await new LivekitAdmin(settings()).removeParticipant("sr-abc", "p2-bob");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: "/twirp/livekit.RoomService/RemoveParticipant", body: { room: "sr-abc", identity: "p2-bob" } });
    expect(seen[0]?.grant).toMatchObject({ room: "sr-abc", roomAdmin: true });
  });

  it("signs a short-lived token per request, with the key pair of the call tokens", async () => {
    const now = Date.now();
    await new LivekitAdmin(settings(), { now: () => now }).removeParticipant("sr-abc", "p2-bob");
    expect(seen[0]?.exp).toBe(Math.floor(now / 1000) + 60);
    seen.length = 0;
    await expect(new LivekitAdmin(settings({ apiSecret: "another-secret-0123456789abcdef0123456" })).removeParticipant("sr-abc", "p2-bob")).rejects.toMatchObject({ status: 401 });
    expect(seen[0]?.tokenError).toBeTruthy();
  });
});

describe("LivekitAdmin errors", () => {
  it("treats Twirp not_found as 'not there': an empty room, nothing to mute, already removed", async () => {
    script = () => ({ status: 404, body: { code: "not_found", msg: "room does not exist" } });
    const admin = new LivekitAdmin(settings());
    expect(await admin.listParticipants("sr-gone")).toEqual([]);
    expect(await admin.muteMicrophone("sr-gone", "p2-bob")).toBe(false);
    await expect(admin.removeParticipant("sr-gone", "p2-bob")).resolves.toBeUndefined();
  });

  it("raises CallAdminError for server errors, a refused token, a dead server and a server that never answers", async () => {
    script = () => ({ status: 500, body: { code: "internal", msg: "boom" } });
    await expect(new LivekitAdmin(settings()).listParticipants("sr-abc")).rejects.toMatchObject({ name: "Error", status: 500, twirpCode: "internal" });
    script = () => ({ status: 502, body: "<html>bad gateway</html>" });
    await expect(new LivekitAdmin(settings()).removeParticipant("sr-abc", "p2")).rejects.toBeInstanceOf(CallAdminError);

    script = () => "hang";
    await expect(new LivekitAdmin(settings(), { timeoutMs: 50 }).removeParticipant("sr-abc", "p2")).rejects.toBeInstanceOf(CallAdminError);

    media.closeAllConnections();
    await new Promise<void>((resolve) => media.close(() => resolve()));
    await expect(new LivekitAdmin(settings()).listParticipants("sr-abc")).rejects.toBeInstanceOf(CallAdminError);
    media = createServer(); // so that afterEach has something to close
  });

  it("refuses a LIVEKIT_URL it cannot derive an origin from", () => {
    expect(() => new LivekitAdmin(settings({ url: "ftp://nope" }))).toThrow(/LIVEKIT_URL/);
  });
});

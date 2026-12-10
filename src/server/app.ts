import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import {
  MAX_PARTICIPANTS,
  type CallTokenResponse,
  type DeclareTrackRequest,
  type FinalizeRequest,
  type JoinInfoResponse,
  type SettingsResponse,
  type SeatRequest,
  type StatusRequest,
  type TakeResponse,
  type UpdateSettingsRequest,
} from "../shared/protocol.js";
import { systemClock, type Clock } from "./clock.js";
import { Collector } from "./collector.js";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";
import { precompressedFile, sendJson } from "./compress.js";
import { LivekitAdmin, type CallAdmin } from "./livekit-admin.js";
import { callRoomName, issueCallToken, livekitOrigins } from "./livekit.js";
import { loadavg } from "node:os";
import { postRoutes } from "./post/api.js";
import { doneJobEvent, failedJobEvent } from "./post/job-telemetry.js";
import type { AsrEngine } from "./post/asr.js";
import { PostProduction } from "./post/index.js";
import { clientAddress, createRateLimits, enforce } from "./rate-limit.js";
import type { Storage } from "./storage/index.js";
import { logLine } from "./post/jobs.js";
import { createTelemetry } from "./telemetry.js";
import { verifyToken, type TokenClaims } from "./tokens.js";
import * as v from "./validate.js";

/** An API request that takes this long to answer is logged (S-1160: requests stalled for tens of seconds and nothing recorded it). */
const SLOW_REQUEST_MS = 1000;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".tflite": "application/octet-stream",
};

/** The page may only connect to itself and, when a call is configured, to that one LiveKit origin (signalling over wss, validation over https). */
function contentSecurityPolicy(call: Config["call"]): string {
  const origins = call ? livekitOrigins(call.url) : null;
  return [
    "default-src 'self'",
    // 'wasm-unsafe-eval' only: the cut-out model of the studio (MediaPipe) is WebAssembly served from this origin. No 'unsafe-eval', no inline script, no blob: worker (ADR 0001, D17).
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src 'self'${origins ? ` ${origins.ws} ${origins.http}` : ""}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

const SMALL_BODY_BYTES = 4096;

export interface App {
  server: Server;
  collector: Collector;
  post: PostProduction;
}

export interface AppOptions {
  /** Time source of seats, takes, the sweep and the rate limits (tests inject one). */
  now?: Clock;
  /** The media server's admin API. Default: LiveKit's, when a call is configured. */
  admin?: CallAdmin | null;
  /** Sweep interval for tests; see `SWEEP_INTERVAL_MS`. */
  sweepIntervalMs?: number;
}

export function createApp(config: Config, storage: Storage, asr?: AsrEngine, options: AppOptions = {}): App {
  const now = options.now ?? systemClock;
  const admin = options.admin !== undefined ? options.admin : config.call ? new LivekitAdmin(config.call) : null;
  const collector = new Collector(config, storage, { now, admin, ...(options.sweepIntervalMs === undefined ? {} : { sweepIntervalMs: options.sweepIntervalMs }) });
  const limits = createRateLimits(config.rateLimit, now);
  const csp = contentSecurityPolicy(config.call);
  const post = new PostProduction(config, storage, asr);
  post.jobs.holdHeavy = () => config.post.holdDuringTake && collector.liveTakeCount() > 0;
  collector.onLiveTakesChanged = () => post.jobs.pump();
  const telemetry = createTelemetry(config.telemetry);
  post.jobs.onFailed = (job) => telemetry.capture("job_failed", failedJobEvent(job));
  post.jobs.onDone = (job) => {
    if (job.kind === "conform") telemetry.capture("project_ready", {});
    telemetry.capture("job_done", doneJobEvent(job, post.jobs.threads, loadavg()[0] ?? 0));
  };
  collector.onRemuxFailed = () => telemetry.capture("remux_failed", {});
  // the server prepares an ended session itself once its last track is remuxed (S-1160): the page only shows the progress
  collector.onTrackRemuxed = (sid) => void post.autoPrepare(sid).catch((error: unknown) => console.error(`session ${sid}: not prepared by the server: ${error instanceof Error ? error.message : String(error)}`));
  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => fail(res, error));
  });

  const json = sendJson;

  function fail(res: ServerResponse, error: unknown): void {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof HttpError) {
      json(res, error.status, { error: error.code, ...error.extra }, error.headers);
      return;
    }
    console.error("unhandled request error", error);
    telemetry.capture("server_error", { error: error instanceof Error ? error.constructor.name : "unknown" });
    json(res, 500, { error: "internal_error" });
  }

  async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > limit) throw new HttpError(413, "body_too_large");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks);
  }

  async function readJson(req: IncomingMessage, limit = 1024 * 1024): Promise<Record<string, unknown>> {
    const raw = await readBody(req, limit);
    if (raw.length === 0) return {};
    try {
      return v.asObject(JSON.parse(raw.toString("utf8")));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "invalid_json");
    }
  }

  /**
   * The token comes in the Authorization header. A `token` query parameter is accepted only where the browser cannot send a header:
   * a participant token for the event stream (EventSource), and a short-lived media token for the project's media and transcript files and its job event stream
   * files (media elements, downloads). A media token is good for nothing else.
   */
  function claims(req: IncomingMessage, url: URL, role: TokenClaims["role"], sid: string): TokenClaims {
    const header = req.headers.authorization;
    const fromHeader = header?.startsWith("Bearer ") ? header.slice(7) : null;
    const token = fromHeader ?? url.searchParams.get("token");
    const verified = token ? verifyToken(config.tokenSecret, token) : null;
    if (!verified) throw new HttpError(401, "unauthorized");
    if (verified.sid !== sid) throw new HttpError(403, "forbidden");
    if (fromHeader === null) {
      const tail = url.pathname.split("/").filter(Boolean).slice(3); // after "api", "sessions", the id
      const events = role === "participant" && verified.role === "participant" && req.method === "GET" && tail.length === 1 && tail[0] === "events";
      const media = role === "participant" && verified.role === "media" && req.method === "GET" && tail[0] === "project" && (tail[1] === "media" || tail[1] === "transcript" || (tail[1] === "events" && tail.length === 2));
      if (!events && !media) throw new HttpError(401, "unauthorized");
      return media ? { ...verified, role: "participant" } : verified;
    }
    if (verified.role !== role) throw new HttpError(403, "forbidden");
    return verified;
  }

  function participant(req: IncomingMessage, url: URL, sid: string): TokenClaims & { pid: string } {
    const verified = claims(req, url, "participant", sid);
    if (!verified.pid) throw new HttpError(403, "forbidden");
    return verified as TokenClaims & { pid: string };
  }

  function host(req: IncomingMessage, url: URL, sid: string): TokenClaims & { pid: string } {
    const verified = participant(req, url, sid);
    if (!verified.host) throw new HttpError(403, "host_only");
    return verified;
  }

  const userAgent = (req: IncomingMessage): string | null => {
    const value = req.headers["user-agent"];
    return typeof value === "string" ? value : null;
  };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"

    if (method === "GET" && parts[0] === "health" && parts.length === 1) {
      json(res, 200, { ok: true, version: config.version });
      return;
    }
    if (method === "GET" && parts[0] === "config" && parts.length === 1) {
      json(res, 200, { createKeyRequired: config.createKey !== null, maxParticipants: MAX_PARTICIPANTS, version: config.version });
      return;
    }
    if (method === "POST" && parts[0] === "sessions" && parts.length === 1) {
      enforce(limits.createPerAddress, clientAddress(req, config.trustProxy));
      const body = await readJson(req, SMALL_BODY_BYTES);
      const name = v.displayName(body.name, "name", 60);
      const createKey = body.createKey === undefined ? undefined : v.str(body.createKey, "createKey", 200);
      const created = await collector.createSession(name, createKey, userAgent(req));
      telemetry.capture("session_created", {});
      json(res, 201, created);
      return;
    }
    if (parts[0] !== "sessions" || parts.length < 2) throw new HttpError(404, "not_found");
    const sid = v.id(parts[1], "sessionId");
    const rest = parts.slice(2);

    if (method === "POST" && rest.length === 1 && rest[0] === "join") {
      const invite = claims(req, url, "invite", sid);
      enforce(limits.joinPerAddress, clientAddress(req, config.trustProxy));
      enforce(limits.joinPerSession, sid);
      const body = await readJson(req, SMALL_BODY_BYTES);
      const joined = await collector.join(sid, invite.iid, v.displayName(body.name, "name", 60), userAgent(req));
      telemetry.capture("session_joined", { participants: (await collector.view(sid, joined.participantId)).seatsUsed });
      json(res, 201, joined);
      return;
    }

    if (method === "GET" && rest.length === 1 && rest[0] === "join-info") {
      const invite = claims(req, url, "invite", sid);
      const info: JoinInfoResponse = await collector.joinInfo(sid, invite.iid);
      json(res, 200, info);
      return;
    }

    if (method === "POST" && rest.length === 1 && rest[0] === "claim") {
      const claim = claims(req, url, "claim", sid);
      json(res, 200, await collector.redeemClaim(sid, claim));
      return;
    }

    const who = participant(req, url, sid);
    await collector.authorize(sid, who); // per-participant revocation: the token's generation must be the current one

    if (method === "POST" && rest.length === 2 && rest[0] === "invite" && rest[1] === "revoke") {
      host(req, url, sid);
      json(res, 200, await collector.revokeInvite(sid, who.pid));
      return;
    }

    if (method === "POST" && rest.length === 1 && rest[0] === "media-token") {
      json(res, 201, collector.mediaToken(sid, who));
      return;
    }

    if (method === "POST" && rest.length === 1 && rest[0] === "claim-links") {
      host(req, url, sid);
      json(res, 201, await collector.claimToken(sid, who.pid));
      return;
    }
    if (method === "GET" && rest.length === 0) {
      json(res, 200, await collector.view(sid, who.pid));
      return;
    }
    if (method === "GET" && rest.length === 1 && rest[0] === "events") {
      await collector.subscribe(sid, who.pid, res);
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "leave") {
      json(res, 200, await collector.leave(sid, who.pid));
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "rejoin") {
      enforce(limits.joinPerAddress, clientAddress(req, config.trustProxy));
      json(res, 200, await collector.rejoin(sid, who.pid));
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "seat") {
      const body = await readJson(req, SMALL_BODY_BYTES);
      const request: SeatRequest = { seat: v.studioSeat(body.seat, "seat") };
      json(res, 200, await collector.setSeat(sid, who.pid, request.seat));
      return;
    }
    if (method === "PATCH" && rest.length === 1 && rest[0] === "settings") {
      host(req, url, sid);
      const body = await readJson(req, SMALL_BODY_BYTES);
      const patch: UpdateSettingsRequest = {};
      for (const key of ["lobby", "locked", "autoTake"] as const) {
        if (body[key] === undefined) continue;
        if (typeof body[key] !== "boolean") throw new HttpError(400, "invalid_field", { field: key });
        patch[key] = body[key];
      }
      if (body.studio !== undefined) patch.studio = v.studioSetting(body.studio, "studio");
      const response: SettingsResponse = { settings: await collector.updateSettings(sid, who.pid, patch) };
      json(res, 200, response);
      return;
    }
    if (method === "POST" && rest.length === 2 && rest[0] === "take" && (rest[1] === "start" || rest[1] === "stop")) {
      host(req, url, sid);
      const take = rest[1] === "start" ? await collector.startTake(sid, who.pid) : await collector.stopTake(sid, who.pid);
      const response: TakeResponse = { take };
      json(res, 200, response);
      return;
    }
    if (method === "POST" && rest[0] === "participants") {
      host(req, url, sid);
      if (rest.length === 2 && rest[1] === "mute-all") {
        json(res, 200, await collector.muteAll(sid, who.pid));
        return;
      }
      if (rest.length === 3) {
        const pid = v.str(rest[1], "participantId", 64);
        if (rest[2] === "admit") {
          json(res, 200, await collector.admit(sid, who.pid, pid));
          return;
        }
        if (rest[2] === "deny") {
          json(res, 200, await collector.deny(sid, who.pid, pid));
          return;
        }
        if (rest[2] === "remove") {
          json(res, 200, await collector.remove(sid, who.pid, pid));
          return;
        }
        if (rest[2] === "revoke") {
          json(res, 200, await collector.revokeParticipant(sid, who.pid, pid));
          return;
        }
        if (rest[2] === "mute") {
          json(res, 200, await collector.mute(sid, who.pid, pid));
          return;
        }
      }
      throw new HttpError(404, "not_found");
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "call-token") {
      if (!config.call) throw new HttpError(503, "call_disabled");
      const caller = await collector.callParticipant(sid, who.pid);
      enforce(limits.callTokenPerParticipant, `${sid}/${who.pid}`);
      const issued = issueCallToken(config.call, { room: callRoomName(sid), identity: who.pid, name: caller.name, host: caller.host });
      const body: CallTokenResponse = {
        url: config.call.url,
        token: issued.token,
        expiresAtMs: issued.expiresAtMs,
        room: callRoomName(sid),
        identity: who.pid,
        host: caller.host,
      };
      json(res, 200, body);
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "clock") {
      json(res, 200, collector.clock());
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "status") {
      const body = await readJson(req);
      const state = body.state;
      if (state !== "idle" && state !== "ready" && state !== "recording" && state !== "stopped") throw new HttpError(400, "invalid_field", { field: "state" });
      if (!Array.isArray(body.kinds)) throw new HttpError(400, "invalid_field", { field: "kinds" });
      if (body.micState !== undefined && body.micState !== "retrying" && body.micState !== "failed") throw new HttpError(400, "invalid_field", { field: "micState" });
      if (body.callOnly !== undefined && typeof body.callOnly !== "boolean") throw new HttpError(400, "invalid_field", { field: "callOnly" });
      if (body.callOnly === true && (state === "recording" || body.kinds.length > 0)) throw new HttpError(400, "invalid_field", { field: "callOnly" });
      const request: StatusRequest = {
        state,
        kinds: body.kinds.map((item) => v.kind(item, "kinds")),
        ...(body.consentVersion === undefined ? {} : { consentVersion: v.str(body.consentVersion, "consentVersion", 40) }),
        ...(body.callOnly === undefined ? {} : { callOnly: body.callOnly }),
        ...(body.micState === undefined ? {} : { micState: body.micState }),
        ...(body.studioFallback === undefined ? {} : { studioFallback: v.studioFallback(body.studioFallback, "studioFallback") }),
      };
      const before = await collector.setStatus(sid, who.pid, request);
      if (request.state === "recording" && before !== "recording") {
        telemetry.capture("recording_started", { audio: request.kinds.includes("audio"), camera: request.kinds.includes("camera"), screen: request.kinds.includes("screen") });
      } else if (request.state !== "recording" && before === "recording") {
        telemetry.capture("recording_stopped", {});
      }
      res.writeHead(204).end();
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "capture-events") {
      const body = await readJson(req);
      await collector.addCaptureEvents(sid, who.pid, v.captureEvents(body.events, "events"));
      res.writeHead(204).end();
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "markers") {
      host(req, url, sid);
      json(res, 201, await collector.createMarker(sid));
      return;
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "end") {
      host(req, url, sid);
      const body = await readJson(req);
      const alreadyEnded = (await collector.view(sid, who.pid)).ended;
      const manifest = await collector.endSession(sid, body.force === true);
      if (!alreadyEnded) telemetry.capture("session_ended", { participants: manifest.participants.length });
      json(res, 200, manifest);
      return;
    }
    if (method === "GET" && rest.length === 1 && rest[0] === "manifest") {
      host(req, url, sid);
      json(res, 200, await collector.manifest(sid));
      return;
    }

    if (rest[0] === "project") {
      host(req, url, sid);
      if (await postRoutes(post, { json, readJson }, req, res, sid, rest.slice(1))) return;
      throw new HttpError(404, "not_found");
    }

    if (rest[0] === "tracks") {
      if (method === "POST" && rest.length === 1) {
        const body = await readJson(req);
        const request: DeclareTrackRequest = {
          trackId: v.id(body.trackId, "trackId"),
          kind: v.kind(body.kind, "kind"),
          mime: v.str(body.mime, "mime", 120),
          settings: v.settings(body.settings, "settings"),
          startClientMs: v.num(body.startClientMs, "startClientMs"),
          startCallClientMs: v.num(body.startCallClientMs, "startCallClientMs"),
          offsetMs: v.num(body.offsetMs, "offsetMs"),
          rttMs: v.num(body.rttMs, "rttMs"),
          clockSamples: v.clockSamples(body.clockSamples, "clockSamples"),
          ...(body.startedBy === undefined ? {} : { startedBy: v.startReason(body.startedBy, "startedBy") }),
          ...(body.take === undefined ? {} : { take: v.nonNegativeInt(body.take, "take") }),
          ...(body.studio === undefined ? {} : { studio: v.studioTrack(body.studio, "studio") }),
        };
        // A studio track says which studio and seat it shows; no other kind carries that.
        if ((request.kind === "studio") !== (request.studio !== undefined)) throw new HttpError(400, "invalid_field", { field: "studio" });
        json(res, 200, await collector.declareTrack(sid, who.pid, request));
        return;
      }
      const tid = v.id(rest[1], "trackId");
      if (method === "GET" && rest.length === 2) {
        json(res, 200, await collector.trackState(sid, who.pid, tid));
        return;
      }
      if (method === "PUT" && rest.length === 3 && rest[2] === "data") {
        const offset = v.nonNegativeInt(Number(url.searchParams.get("offset")), "offset");
        const body = await readBody(req, config.maxUploadBytes);
        const digest = req.headers["x-sha256"];
        json(res, 200, await collector.receive(sid, who.pid, tid, offset, body, typeof digest === "string" ? digest : undefined));
        return;
      }
      if (method === "POST" && rest.length === 3 && rest[2] === "finalize") {
        const body = await readJson(req);
        const request: FinalizeRequest = {
          totalBytes: v.nonNegativeInt(body.totalBytes, "totalBytes"),
          chunkCount: v.nonNegativeInt(body.chunkCount, "chunkCount"),
          endClientMs: body.endClientMs === null ? null : v.num(body.endClientMs, "endClientMs"),
          ...(body.lastSampleClientMs === undefined || body.lastSampleClientMs === null ? {} : { lastSampleClientMs: v.num(body.lastSampleClientMs, "lastSampleClientMs") }),
          endReason: v.endReason(body.endReason, "endReason"),
          clockSamples: v.clockSamples(body.clockSamples, "clockSamples"),
          markers: v.markers(body.markers, "markers"),
        };
        json(res, 200, await collector.finalizeTrack(sid, who.pid, tid, request));
        return;
      }
    }
    throw new HttpError(404, "not_found");
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method_not_allowed");
    let relative: string;
    try {
      relative = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, "bad_path");
    }
    const root = config.webDir;
    let target = path.resolve(root, `.${relative}`);
    if (target !== root && !target.startsWith(root + path.sep)) throw new HttpError(404, "not_found");
    let info = await stat(target).catch(() => null);
    if (!info || info.isDirectory()) {
      // Client side routes (/join/<id>) all serve the single page app.
      relative = "/index.html";
      target = path.join(root, "index.html");
      info = await stat(target).catch(() => null);
      if (!info) throw new HttpError(404, "web_client_not_built");
    }
    const extension = path.extname(target);
    const packed = await precompressedFile(req, target);
    res.writeHead(200, {
      "content-type": MIME[extension] ?? "application/octet-stream",
      "content-length": packed?.size ?? info.size,
      "cache-control": relative.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      vary: "Accept-Encoding",
      ...(packed ? { "content-encoding": packed.encoding } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(packed?.path ?? target);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", csp);
    res.setHeader("permissions-policy", "microphone=(self), camera=(self), display-capture=(self)");
    res.setHeader("x-robots-tag", "noindex, nofollow");
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      const startedAt = performance.now();
      try {
        await api(req, res, url);
      } finally {
        // the time to the answer (a stream that follows, an event stream or a media file, is not counted); the path only, never the query (tokens)
        const ms = Math.round(performance.now() - startedAt);
        if (ms >= SLOW_REQUEST_MS) logLine({ event: "slow_request", method: req.method, path: url.pathname, status: res.statusCode, ms });
      }
      return;
    }
    await serveStatic(req, res, url);
  }

  return { server, collector, post };
}

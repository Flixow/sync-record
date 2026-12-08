import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  CLAIM_MINUTES,
  MAX_CAPTURE_EVENTS,
  MAX_PARTICIPANTS,
  type CaptureEvent,
  type ClaimLinkResponse,
  type ClaimResponse,
  type ClockResponse,
  type DeclareTrackRequest,
  type FinalizeRequest,
  type JoinInfoResponse,
  type JoinResponse,
  type Manifest,
  type MarkerEvent,
  type MicState,
  type MuteResponse,
  type ParticipantActionResponse,
  type PresenceState,
  type RosterEntry,
  type ServerEvent,
  type SessionSettings,
  type SessionView,
  type SeatResponse,
  type StatusRequest,
  type StudioFallback,
  type TakeView,
  type TrackKind,
  type TrackStateResponse,
  type UpdateSettingsRequest,
} from "../shared/protocol.js";
import { systemClock, type Clock } from "./clock.js";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";
import type { CallAdmin } from "./livekit-admin.js";
import { callRoomName } from "./livekit.js";
import { buildManifest } from "./manifest.js";
import { normalizeSession, type InviteRecord, type ParticipantRecord, type SessionRecord, type TrackRecord } from "./model.js";
import { recordingExtension } from "../shared/recording-format.js";
import { remuxTrack } from "./remux.js";
import { chooseStudioSeat, decideJoin, hasFreeSeat, isAbandoned, nextStudioSeat, seatsUsed } from "./seats.js";
import type { Storage } from "./storage/index.js";
import { closeTakeAtEnd, runningTake, startTake, stopTake, takeView } from "./take.js";
import { issueToken, type TokenClaims } from "./tokens.js";
import { freeBytes } from "./post/jobs.js";

const MARKER_LEAD_MS = 3000;
export const CLAIM_TTL_MS = CLAIM_MINUTES * 60_000;
/** Lifetime of a media token: long enough for one editing visit (the page asks for a new one when it opens). */
export const MEDIA_TOKEN_TTL_MS = 12 * 3_600_000;
const PART_NAME = /^\d{12}$/;
const MAX_TRACKS_PER_PARTICIPANT = 300;
const MAX_STREAMS_PER_PARTICIPANT = 3;
const TIMING_WINDOW_MS = 24 * 3_600_000;
const INGEST_MIN_FREE_BYTES = 256 * 1024 * 1024;
/** How often the enforcement sweep looks at the media server while a removal is recent. */
export const SWEEP_INTERVAL_MS = 5000;

interface Presence {
  state: PresenceState;
  kinds: TrackKind[];
  callOnly: boolean;
  micState?: MicState;
  studioFallback?: StudioFallback;
}

interface TrackRuntime {
  received: number;
  /** Serialises uploads of one track so offsets are checked against a stable byte count. */
  queue: Promise<unknown>;
}

interface SessionRuntime {
  record: SessionRecord;
  presence: Map<string, Presence>;
  streams: Map<string, Set<ServerResponse>>;
  tracks: Map<string, TrackRuntime>;
  /** When each participant was last heard from (any authenticated request, or an event stream closing). Not persisted: a restart counts as being seen. */
  lastSeen: Map<string, number>;
  /** Participants removed from a call they may still hold a token for, and when: the sweep's worklist. Not persisted. */
  removedAt: Map<string, number>;
  persistChain: Promise<void>;
}

export interface CollectorOptions {
  /** Time source of seats, takes and the sweep (tests inject one). Tokens keep the real clock. */
  now?: Clock;
  /** The media server's admin API. Null: no call, so nothing to mute or remove there. */
  admin?: CallAdmin | null;
  sweepIntervalMs?: number;
}

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20)
    .replace(/-+$/g, "");
  return slug || "guest";
}

function sameSecret(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

const partKey = (sid: string, pid: string, tid: string, offset: number): string =>
  `session/${sid}/raw/${pid}/${tid}/${String(offset).padStart(12, "0")}`;
const partPrefix = (sid: string, pid: string, tid: string): string => `session/${sid}/raw/${pid}/${tid}/`;

export class Collector {
  private readonly sessions = new Map<string, SessionRuntime>();
  private remuxChain: Promise<void> = Promise.resolve();
  private readonly remuxing = new Set<string>();
  private readonly heartbeat: NodeJS.Timeout;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly now: Clock;
  private readonly admin: CallAdmin | null;
  private readonly sweepIntervalMs: number;
  /** Called when a take starts or ends (the job runner re-checks its hold). */
  onLiveTakesChanged: (() => void) | null = null;
  /** Called when a track could not be remuxed (the telemetry hook; carries nothing). */
  onRemuxFailed: (() => void) | null = null;
  /**
   * Called after a track of an ended session was remuxed and the manifest written again: the post-production side makes the project and
   * starts preparing it once no track is pending any more (it asks the manifest; this hook carries only the session).
   */
  onTrackRemuxed: ((sid: string) => void) | null = null;

  constructor(
    private readonly config: Config,
    private readonly storage: Storage,
    options: CollectorOptions = {},
  ) {
    this.now = options.now ?? systemClock;
    this.admin = options.admin ?? null;
    this.sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.heartbeat = setInterval(() => {
      for (const runtime of this.sessions.values()) {
        for (const set of runtime.streams.values()) for (const res of set) res.write(": ping\n\n");
      }
    }, 20_000);
    this.heartbeat.unref();
  }

  close(): void {
    clearInterval(this.heartbeat);
    this.stopSweep();
    for (const runtime of this.sessions.values()) {
      for (const set of runtime.streams.values()) for (const res of set) res.end();
    }
  }

  /** Resolves once queued remux work has finished (used by tests and graceful shutdown). */
  async idle(): Promise<void> {
    await this.remuxChain;
  }

  /** Sessions in memory that have a take running now. Sessions not loaded since a restart are not counted: nobody is connected to them. */
  liveTakeCount(): number {
    let count = 0;
    for (const runtime of this.sessions.values()) if (runtime.record.endedAtMs === null && runningTake(runtime.record) !== null) count += 1;
    return count;
  }

  // ---- sessions ----------------------------------------------------------

  async createSession(name: string, createKey: string | undefined, userAgent: string | null) {
    if (this.config.createKey !== null && !(createKey !== undefined && sameSecret(createKey, this.config.createKey))) {
      throw new HttpError(403, "create_key_invalid");
    }
    const id = randomBytes(10).toString("hex");
    const record: SessionRecord = {
      id,
      createdAtMs: this.now(),
      endedAtMs: null,
      participants: [],
      tracks: [],
      settings: { lobby: this.config.lobbyDefault, locked: false, autoTake: this.config.autoTakeDefault, studio: null },
      takes: [],
    };
    const runtime = this.adopt(record);
    const host = this.addParticipant(runtime, name, true, "active", userAgent);
    const invite = this.newInvite(record);
    await this.persist(runtime);
    return {
      sessionId: id,
      participantId: host.id,
      participantToken: this.participantToken(id, host),
      inviteToken: this.inviteToken(id, invite),
    };
  }

  /**
   * Checks a participant token against the session: the participant must exist and the token's generation must be their current
   * one (a revoked participant's older tokens are refused here, without rotating the signing secret).
   */
  async authorize(sid: string, claims: TokenClaims): Promise<void> {
    // A session known only by its recorded files (no session.json: an imported recording) has no participant state to check.
    if (!this.sessions.has(sid) && !(await this.storage.get(`session/${sid}/session.json`))) return;
    const runtime = await this.load(sid);
    const found = runtime.record.participants.find((participant) => participant.id === claims.pid);
    if (!found) throw new HttpError(403, "forbidden");
    if ((claims.gen ?? 0) !== (found.tokenGen ?? 0)) throw new HttpError(401, "token_revoked");
  }

  /** The live server-side invite an invite token names, or a refusal: unknown, revoked, used up or past its absolute end. */
  private liveInvite(record: SessionRecord, iid: string | undefined): InviteRecord {
    const invite = iid === undefined ? undefined : (record.invites ?? []).find((entry) => entry.id === iid);
    if (!invite) throw new HttpError(403, "invite_invalid");
    if (invite.revoked) throw new HttpError(403, "invite_revoked");
    if (invite.uses >= invite.maxUses) throw new HttpError(403, "invite_used_up");
    if (invite.expiresAtMs < Date.now()) throw new HttpError(403, "invite_expired");
    return invite;
  }

  private newInvite(record: SessionRecord): InviteRecord {
    const now = Date.now();
    const invite: InviteRecord = { id: randomBytes(8).toString("hex"), createdAtMs: now, expiresAtMs: now + this.config.inviteTtlMs, maxUses: this.config.inviteMaxUses, uses: 0, revoked: false };
    record.invites = [...(record.invites ?? []), invite];
    return invite;
  }

  /** Host: revokes every invite link of the session and answers with a fresh one. */
  async revokeInvite(sid: string, hostPid: string): Promise<{ inviteToken: string }> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    for (const invite of runtime.record.invites ?? []) invite.revoked = true;
    const invite = this.newInvite(runtime.record);
    this.log(sid, `invite revoked, new ${invite.id}`);
    await this.persist(runtime);
    return { inviteToken: this.inviteToken(sid, invite) };
  }

  /** Host: removes a participant and revokes every token they hold (bumps their token generation). */
  async revokeParticipant(sid: string, hostPid: string, targetPid: string): Promise<ParticipantActionResponse> {
    const result = await this.remove(sid, hostPid, targetPid);
    const runtime = await this.load(sid);
    const target = this.target(runtime, targetPid);
    target.tokenGen = (target.tokenGen ?? 0) + 1;
    this.log(sid, `tokens revoked ${target.id}`);
    await this.persist(runtime);
    return result;
  }

  /**
   * A new participant through the invite link: `waiting` when the session has a lobby, else seated. There is no `await` between
   * the checks and the insert, so of several requests for the last seat exactly one wins.
   */
  async join(sid: string, iid: string | undefined, name: string, userAgent: string | null): Promise<JoinResponse> {
    const runtime = await this.load(sid);
    const { record } = runtime;
    if (record.endedAtMs !== null) throw new HttpError(409, "session_ended");
    const invite = this.liveInvite(record, iid);
    let decision = decideJoin(record.participants, record.settings);
    if ("refused" in decision && decision.refused === "session_full") {
      this.releaseAbandonedSeats(runtime);
      decision = decideJoin(record.participants, record.settings);
    }
    if ("refused" in decision) throw new HttpError(409, decision.refused);
    const participant = this.addParticipant(runtime, name, false, decision.status, userAgent);
    invite.uses += 1;
    this.log(sid, `join ${participant.id} ${participant.status}`);
    await this.persist(runtime);
    this.broadcastRoster(runtime);
    return { sessionId: sid, participantId: participant.id, participantToken: this.participantToken(sid, participant), status: participant.status };
  }

  /** What a person with the invite link is told before joining. The session must exist and be running, like for a join. */
  async joinInfo(sid: string, iid: string | undefined): Promise<JoinInfoResponse> {
    const runtime = await this.load(sid);
    if (runtime.record.endedAtMs !== null) throw new HttpError(409, "session_ended");
    this.liveInvite(runtime.record, iid);
    return { lobby: runtime.record.settings.lobby, studio: runtime.record.settings.studio, seat: nextStudioSeat(runtime.record.participants) };
  }

  /** A known participant who left (or whose seat was released as abandoned) takes a seat again. Not subject to the lobby or the lock: they were admitted before. */
  async rejoin(sid: string, pid: string): Promise<JoinResponse> {
    const runtime = await this.load(sid);
    const participant = this.member(runtime, pid);
    if (participant.status === "removed") throw new HttpError(403, "removed");
    if (participant.status === "left") {
      if (participant.admitted === false) throw new HttpError(403, "not_admitted"); // left the lobby before the host let them in: back through the invite link, and the lobby
      if (runtime.record.endedAtMs !== null) throw new HttpError(409, "session_ended");
      if (!hasFreeSeat(runtime.record.participants)) this.releaseAbandonedSeats(runtime);
      if (!hasFreeSeat(runtime.record.participants)) throw new HttpError(409, "session_full");
      participant.status = "active";
      participant.leftAtMs = null;
      this.seatStudio(runtime, participant);
      await this.persist(runtime);
      this.sendTo(runtime, pid, { type: "you", status: "active" });
      this.broadcastRoster(runtime);
    }
    return { sessionId: sid, participantId: pid, participantToken: this.participantToken(sid, participant), status: participant.status };
  }

  async view(sid: string, pid: string): Promise<SessionView> {
    const runtime = await this.load(sid);
    const caller = this.member(runtime, pid);
    return {
      renewedToken: this.participantToken(sid, caller),
      ...(caller.host ? { renewedInviteToken: this.hostInviteToken(runtime.record) } : {}),
      sessionId: sid,
      ended: runtime.record.endedAtMs !== null,
      maxParticipants: MAX_PARTICIPANTS,
      seatsUsed: seatsUsed(runtime.record.participants),
      you: { participantId: caller.id, host: caller.host, status: caller.status, admitted: caller.admitted !== false },
      settings: runtime.record.settings,
      take: takeView(runtime.record),
      roster: this.rosterFor(runtime, caller),
      callEnabled: this.config.call !== null,
    };
  }

  /** Who the caller is in the call: only an active participant of a session that has not ended may get a call token. */
  async callParticipant(sid: string, pid: string): Promise<{ name: string; host: boolean }> {
    const runtime = await this.load(sid);
    const caller = this.seated(runtime, pid);
    if (runtime.record.endedAtMs !== null) throw new HttpError(409, "session_ended");
    return { name: caller.name, host: caller.host };
  }

  async leave(sid: string, pid: string): Promise<ParticipantActionResponse> {
    const runtime = await this.load(sid);
    const participant = this.member(runtime, pid);
    if (participant.host) throw new HttpError(409, "host_cannot_leave");
    if (participant.status === "removed") throw new HttpError(403, "removed");
    if (participant.status !== "left") {
      participant.status = "left";
      participant.leftAtMs = this.now();
      runtime.presence.delete(pid);
      await this.persist(runtime);
      this.sendTo(runtime, pid, { type: "you", status: "left" });
      this.broadcastRoster(runtime);
    }
    return this.actionResult(runtime, participant);
  }

  // ---- host controls -----------------------------------------------------

  async updateSettings(sid: string, hostPid: string, patch: UpdateSettingsRequest): Promise<SessionSettings> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    const settings = runtime.record.settings;
    if (patch.lobby !== undefined) settings.lobby = patch.lobby;
    if (patch.locked !== undefined) settings.locked = patch.locked;
    if (patch.autoTake !== undefined) settings.autoTake = patch.autoTake;
    if (patch.studio !== undefined) settings.studio = patch.studio;
    await this.persist(runtime);
    this.broadcast(runtime, { type: "settings", settings: { ...settings } });
    return { ...settings };
  }

  async startTake(sid: string, hostPid: string): Promise<TakeView> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    startTake(runtime.record, this.now());
    this.log(sid, `take ${runningTake(runtime.record)?.number ?? "?"} start`);
    return this.takeChanged(runtime);
  }

  async stopTake(sid: string, hostPid: string): Promise<TakeView> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    const running = runningTake(runtime.record)?.number;
    stopTake(runtime.record, this.now());
    this.log(sid, `take ${running ?? "?"} stop`);
    return this.takeChanged(runtime);
  }

  async admit(sid: string, hostPid: string, targetPid: string): Promise<ParticipantActionResponse> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    const target = this.target(runtime, targetPid);
    if (runtime.record.endedAtMs !== null) throw new HttpError(409, "session_ended");
    if (target.status !== "waiting") throw new HttpError(409, "not_waiting");
    if (!hasFreeSeat(runtime.record.participants)) this.releaseAbandonedSeats(runtime);
    if (!hasFreeSeat(runtime.record.participants)) throw new HttpError(409, "session_full");
    target.status = "active";
    this.seatStudio(runtime, target);
    delete target.admitted;
    target.admittedAtMs = this.now();
    this.log(sid, `admit ${target.id}`);
    this.seen(runtime, target.id);
    await this.persist(runtime);
    this.sendTo(runtime, target.id, { type: "you", status: "active" });
    this.broadcastRoster(runtime);
    return this.actionResult(runtime, target);
  }

  async deny(sid: string, hostPid: string, targetPid: string): Promise<ParticipantActionResponse> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    const target = this.target(runtime, targetPid);
    if (target.status !== "waiting") throw new HttpError(409, "not_waiting");
    await this.expel(runtime, target);
    return this.actionResult(runtime, target);
  }

  /**
   * Removes a participant from the session and, best effort, from the call. The collector is the authority: the seat is free and
   * the person is out whether or not the media server answers, and the sweep keeps trying while a cached call token is still valid.
   */
  async remove(sid: string, hostPid: string, targetPid: string): Promise<ParticipantActionResponse> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    const target = this.target(runtime, targetPid);
    if (target.host) throw new HttpError(409, "cannot_target_host");
    const heldCallToken = target.status !== "waiting";
    if (target.status !== "removed") await this.expel(runtime, target);
    if (heldCallToken && this.admin !== null && this.config.call !== null) {
      runtime.removedAt.set(target.id, runtime.removedAt.get(target.id) ?? this.now());
      try {
        await this.admin.removeParticipant(callRoomName(sid), target.id);
      } catch (error) {
        console.warn(`removing ${target.id} from the call failed (the sweep retries): ${error instanceof Error ? error.message : "error"}`);
      }
      this.startSweep();
    }
    return this.actionResult(runtime, target);
  }

  async mute(sid: string, hostPid: string, targetPid: string): Promise<MuteResponse> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    const admin = this.callAdmin();
    const target = this.target(runtime, targetPid);
    if (target.host) throw new HttpError(409, "cannot_target_host");
    if (target.status !== "active") throw new HttpError(409, "not_active");
    const room = callRoomName(sid);
    try {
      if (await admin.muteMicrophone(room, target.id)) return { muted: [target.id] };
      // Nothing was muted: say whether the person is not in the conversation at all or their microphone is simply not live.
      const inCall = (await admin.listParticipants(room)).some((entry) => entry.identity === target.id);
      return { muted: [], skipped: inCall ? "mic_off" : "not_in_call" };
    } catch {
      throw new HttpError(502, "call_unavailable");
    }
  }

  /** Mutes the microphone of every active participant except the host who is publishing one. They can unmute themselves. */
  async muteAll(sid: string, hostPid: string): Promise<MuteResponse> {
    const runtime = await this.load(sid);
    this.hostOf(runtime, hostPid);
    const admin = this.callAdmin();
    const room = callRoomName(sid);
    const muted: string[] = [];
    try {
      const inCall = await admin.listParticipants(room);
      const targets = runtime.record.participants.filter((participant) => participant.status === "active" && !participant.host);
      for (const participant of targets) {
        if (inCall.find((entry) => entry.identity === participant.id)?.microphone !== "live") continue;
        if (await admin.muteMicrophone(room, participant.id)) muted.push(participant.id);
      }
    } catch {
      throw new HttpError(502, "call_unavailable", { muted });
    }
    return { muted };
  }

  /**
   * One look at the media server: anybody removed less than a call-token lifetime ago who is in the room again (a cached token)
   * is removed again. Resolves when done; runs on a timer only while a removal is recent.
   */
  async sweepRemoved(): Promise<void> {
    const admin = this.admin;
    const ttlMs = (this.config.call?.tokenTtlSeconds ?? 0) * 1000;
    if (admin === null || !this.hasRecentRemoval(ttlMs)) {
      this.stopSweep();
      return;
    }
    const at = this.now();
    for (const runtime of this.sessions.values()) {
      const recent = [...runtime.removedAt].filter(([, removed]) => at - removed < ttlMs).map(([pid]) => pid);
      if (recent.length === 0) continue;
      const room = callRoomName(runtime.record.id);
      try {
        const present = await admin.listParticipants(room);
        for (const entry of present) if (recent.includes(entry.identity)) await admin.removeParticipant(room, entry.identity);
      } catch (error) {
        console.warn(`call sweep of ${room} failed: ${error instanceof Error ? error.message : "error"}`);
      }
    }
    if (!this.hasRecentRemoval(ttlMs)) this.stopSweep();
  }

  async claimToken(sid: string, pid: string): Promise<ClaimLinkResponse> {
    const runtime = await this.load(sid);
    if (!this.member(runtime, pid).host) throw new HttpError(403, "host_only");
    const expiresAtMs = Date.now() + CLAIM_TTL_MS;
    const claimToken = issueToken(this.config.tokenSecret, { sid, role: "claim", pid, jti: randomUUID(), exp: expiresAtMs });
    return { claimToken, expiresAtMs };
  }

  async redeemClaim(sid: string, claim: TokenClaims): Promise<ClaimResponse> {
    const runtime = await this.load(sid);
    const host = claim.pid ? runtime.record.participants.find((participant) => participant.id === claim.pid) : undefined;
    if (!host?.host || !claim.jti) throw new HttpError(403, "forbidden");
    const now = Date.now();
    const used = (runtime.record.usedClaims ?? []).filter((entry) => entry.exp >= now);
    if (used.some((entry) => entry.jti === claim.jti)) throw new HttpError(403, "claim_used");
    used.push({ jti: claim.jti, exp: claim.exp });
    runtime.record.usedClaims = used;
    // A claim is the operator's recovery of the host seat: it revokes every older host token and starts a new bounded lifetime.
    host.tokenGen = (host.tokenGen ?? 0) + 1;
    host.tokenSinceMs = now;
    await this.persist(runtime);
    return { sessionId: sid, participantId: host.id, participantToken: this.participantToken(sid, host), status: host.status, name: host.name };
  }

  clock(): ClockResponse {
    const serverRecvMs = this.now();
    return { serverRecvMs, serverSendMs: this.now() };
  }

  /** Returns the state the participant reported before this call (undefined for the first report). */
  async setStatus(sid: string, pid: string, request: StatusRequest): Promise<PresenceState | undefined> {
    const runtime = await this.load(sid);
    const participant = this.seated(runtime, pid);
    const before = runtime.presence.get(pid)?.state;
    const beforeMic = runtime.presence.get(pid)?.micState;
    if (before !== request.state || beforeMic !== request.micState) this.log(sid, `presence ${pid} ${request.state}${request.micState ? ` mic ${request.micState}` : ""}`);
    runtime.presence.set(pid, {
      state: request.state,
      kinds: request.kinds,
      callOnly: request.callOnly === true,
      ...(request.micState ? { micState: request.micState } : {}),
      ...(request.studioFallback ? { studioFallback: request.studioFallback } : {}),
    });
    if (request.consentVersion !== undefined && participant.consent === null) {
      participant.consent = { version: request.consentVersion, atMs: this.now() };
      await this.persist(runtime);
    }
    this.broadcastRoster(runtime);
    return before;
  }

  /**
   * Keeps the microphone losses and re-acquire attempts a participant's client reports, for the manifest. A repeated report of an event
   * (same id) is ignored; at most `MAX_CAPTURE_EVENTS` are kept (the oldest stay: they explain how the trouble began).
   */
  async addCaptureEvents(sid: string, pid: string, events: CaptureEvent[]): Promise<void> {
    const runtime = await this.load(sid);
    const participant = this.seated(runtime, pid);
    const known = participant.captureEvents ?? [];
    const fresh = events.filter((event) => !known.some((item) => item.id === event.id));
    if (fresh.length === 0 || known.length >= MAX_CAPTURE_EVENTS) return;
    participant.captureEvents = [...known, ...fresh].slice(0, MAX_CAPTURE_EVENTS);
    await this.persist(runtime);
  }

  async createMarker(sid: string): Promise<MarkerEvent> {
    const runtime = await this.load(sid);
    const marker: MarkerEvent = { id: randomUUID(), atServerMs: this.now() + MARKER_LEAD_MS };
    this.broadcast(runtime, { type: "marker", marker });
    return marker;
  }

  /**
   * Ends the session: no new participants or tracks, a running take ends with it, every connected client is told
   * to stop, and each finalized track is remuxed. `force` finalizes tracks whose owner
   * never reported the end, using the bytes received so far.
   */
  async endSession(sid: string, force: boolean): Promise<Manifest> {
    const runtime = await this.load(sid);
    const { record } = runtime;
    const firstEnd = record.endedAtMs === null;
    if (firstEnd) record.endedAtMs = this.now();
    const takeClosed = firstEnd && closeTakeAtEnd(record, record.endedAtMs ?? this.now());
    if (force) {
      for (const track of record.tracks) {
        if (track.finalized) continue;
        const received = (await this.trackRuntime(sid, track)).received;
        this.markFinalized(track, {
          totalBytes: received,
          chunkCount: 0,
          endClientMs: null,
          endReason: "forced",
          clockSamples: [],
          markers: [],
        });
      }
    }
    for (const track of record.tracks) {
      if (track.output?.status === "failed") track.output = null; // a repeated end retries failed remuxes
    }
    await this.persist(runtime);
    if (takeClosed) {
      this.broadcast(runtime, { type: "take", take: takeView(record) });
      this.onLiveTakesChanged?.();
    }
    if (firstEnd) this.broadcast(runtime, { type: "ended" });
    this.scheduleRemux(runtime);
    const manifest = await this.manifest(sid);
    await this.storage.put(`session/${sid}/manifest.json`, Buffer.from(JSON.stringify(manifest, null, 2)));
    return manifest;
  }

  async manifest(sid: string): Promise<Manifest> {
    const runtime = await this.load(sid);
    const received = new Map<string, number>();
    for (const track of runtime.record.tracks) received.set(track.id, (await this.trackRuntime(sid, track)).received);
    return buildManifest(runtime.record, this.config.version, (tid) => received.get(tid) ?? 0);
  }

  // ---- tracks ------------------------------------------------------------

  async declareTrack(sid: string, pid: string, request: DeclareTrackRequest): Promise<TrackStateResponse> {
    const runtime = await this.load(sid);
    const caller = this.member(runtime, pid);
    const existing = runtime.record.tracks.find((track) => track.id === request.trackId);
    if (existing) {
      if (existing.pid !== pid) throw new HttpError(403, "forbidden");
      return this.trackState(sid, pid, existing.id); // a retry of a declaration the participant already made, whatever their status is now
    }
    this.assertSeated(caller);
    if (runtime.record.endedAtMs !== null) throw new HttpError(409, "session_ended");
    if (runtime.record.tracks.filter((track) => track.pid === pid).length >= MAX_TRACKS_PER_PARTICIPANT) throw new HttpError(409, "too_many_tracks");
    this.assertPlausibleTiming(runtime.record, request);
    await this.assertDiskRoom();
    const segment = runtime.record.tracks.filter((track) => track.pid === pid && track.kind === request.kind).length + 1;
    runtime.record.tracks.push({
      id: request.trackId,
      pid,
      kind: request.kind,
      segment,
      mime: request.mime,
      settings: request.settings,
      startCallClientMs: request.startCallClientMs,
      startClientMs: request.startClientMs,
      offsetMs: request.offsetMs,
      rttMs: request.rttMs,
      clockSamples: request.clockSamples,
      ...(request.startedBy ? { startedBy: request.startedBy } : {}),
      ...(request.take === undefined ? {} : { take: request.take }),
      ...(request.studio === undefined ? {} : { studio: request.studio }),
      declaredAtMs: this.now(),
      finalized: null,
      output: null,
    });
    await this.persist(runtime);
    return this.trackState(sid, pid, request.trackId);
  }

  /** Data, finalize and state of a participant's own tracks: open to everyone but a person still in the lobby, removed and left included (what was recorded is theirs to finish uploading). */
  async trackState(sid: string, pid: string, tid: string): Promise<TrackStateResponse> {
    const runtime = await this.load(sid);
    const track = this.ownedTrack(runtime, pid, tid);
    return { trackId: tid, received: (await this.trackRuntime(sid, track)).received, finalized: track.finalized !== null };
  }

  /**
   * Appends bytes at `offset`. Chunks of one MediaRecorder stream are not standalone
   * (only the first has the WebM header), so a byte is only ever accepted at the
   * current end of the track: a gap is refused with the offset the client must resume
   * from, and an overlap with data already stored is trimmed, which makes retries safe.
   */
  async receive(sid: string, pid: string, tid: string, offset: number, body: Buffer, sha256: string | undefined) {
    const runtime = await this.load(sid);
    const track = this.ownedTrack(runtime, pid, tid);
    if (sha256 === undefined || createHash("sha256").update(body).digest("hex") !== sha256.toLowerCase()) {
      throw new HttpError(422, "digest_mismatch");
    }
    const state = await this.trackRuntime(sid, track);
    const job = state.queue.then(async () => {
      if (offset > state.received) throw new HttpError(409, "offset_gap", { received: state.received });
      const end = offset + body.length;
      if (end <= state.received) return { received: state.received };
      if (track.finalized) throw new HttpError(409, "track_finalized", { received: state.received });
      const fresh = body.subarray(state.received - offset);
      await this.assertDiskRoom();
      await this.storage.put(partKey(sid, pid, tid, state.received), fresh);
      state.received += fresh.length;
      return { received: state.received };
    });
    state.queue = job.catch(() => undefined);
    return job;
  }

  async finalizeTrack(sid: string, pid: string, tid: string, request: FinalizeRequest): Promise<TrackStateResponse> {
    const runtime = await this.load(sid);
    const track = this.ownedTrack(runtime, pid, tid);
    const state = await this.trackRuntime(sid, track);
    await state.queue;
    if (!track.finalized) {
      if (state.received !== request.totalBytes) {
        this.log(sid, `finalize ${track.id} refused: ${state.received} of ${request.totalBytes} bytes received`);
        throw new HttpError(409, "incomplete", { received: state.received });
      }
      this.markFinalized(track, request);
      await this.persist(runtime);
    }
    this.scheduleRemux(runtime);
    return { trackId: tid, received: state.received, finalized: true };
  }

  // ---- live events -------------------------------------------------------

  /** Any known participant may listen, a person in the lobby or removed included: that is how they learn they were admitted or removed. */
  async subscribe(sid: string, pid: string, res: ServerResponse): Promise<void> {
    const runtime = await this.load(sid);
    const caller = this.member(runtime, pid);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const set = runtime.streams.get(pid) ?? new Set<ServerResponse>();
    runtime.streams.set(pid, set);
    if (set.size >= MAX_STREAMS_PER_PARTICIPANT) {
      const oldest = set.values().next().value;
      if (oldest) oldest.end();
    }
    set.add(res);
    this.send(res, { type: "roster", roster: this.rosterFor(runtime, caller) });
    this.send(res, { type: "settings", settings: { ...runtime.record.settings } });
    this.send(res, { type: "take", take: takeView(runtime.record) });
    if (caller.status !== "active") this.send(res, { type: "you", status: caller.status });
    if (runtime.record.endedAtMs !== null) this.send(res, { type: "ended" });
    this.broadcastRoster(runtime);
    res.on("close", () => {
      set.delete(res);
      this.seen(runtime, pid);
      this.broadcastRoster(runtime);
    });
  }

  private assertPlausibleTiming(record: SessionRecord, request: DeclareTrackRequest): void {
    const invalid = (field: string): HttpError => new HttpError(400, "invalid_field", { field });
    const startServerMs = request.startClientMs + request.offsetMs;
    if (startServerMs < record.createdAtMs - TIMING_WINDOW_MS || startServerMs > this.now() + TIMING_WINDOW_MS) throw invalid("startClientMs");
    if (request.clockSamples.some((sample) => Math.abs(sample.offsetMs - request.offsetMs) > TIMING_WINDOW_MS)) throw invalid("clockSamples");
  }

  private async assertDiskRoom(): Promise<void> {
    if (this.config.storageDriver !== "local") return;
    const free = await freeBytes(this.config.localDir).catch(() => null);
    const required = INGEST_MIN_FREE_BYTES;
    if (free !== null && free < required) throw new HttpError(507, "disk_low", { freeBytes: free, requiredBytes: required });
  }



  // ---- internals ---------------------------------------------------------

  private adopt(record: SessionRecord): SessionRuntime {
    const runtime: SessionRuntime = {
      record,
      presence: new Map(),
      streams: new Map(),
      tracks: new Map(),
      lastSeen: new Map(record.participants.map((participant) => [participant.id, this.now()])),
      removedAt: new Map(),
      persistChain: Promise.resolve(),
    };
    this.sessions.set(record.id, runtime);
    return runtime;
  }

  private async load(sid: string): Promise<SessionRuntime> {
    const cached = this.sessions.get(sid);
    if (cached) return cached;
    const raw = await this.storage.get(`session/${sid}/session.json`);
    if (!raw) throw new HttpError(404, "session_not_found");
    const runtime = this.sessions.get(sid) ?? this.adopt(normalizeSession(JSON.parse(raw.toString("utf8")) as SessionRecord));
    this.scheduleRemux(runtime); // finishes work an earlier collector process did not complete
    return runtime;
  }

  private persist(runtime: SessionRuntime): Promise<void> {
    const write = async (): Promise<void> => {
      await this.storage.put(`session/${runtime.record.id}/session.json`, Buffer.from(JSON.stringify(runtime.record)));
    };
    runtime.persistChain = runtime.persistChain.then(write, write);
    return runtime.persistChain;
  }

  /** Gives a participant who just became active a studio seat: the one they had when nobody else sits there, else the lowest free one (join order). */
  private seatStudio(runtime: SessionRuntime, participant: ParticipantRecord): void {
    const taken = runtime.record.participants.flatMap((other) => (other !== participant && other.status === "active" && other.seat !== undefined ? [other.seat] : []));
    const seat = chooseStudioSeat(taken, participant.seat);
    if (seat !== null) participant.seat = seat;
  }

  /** The participant's own pick of a studio seat. Two active participants never share one: a taken seat is refused. */
  async setSeat(sid: string, pid: string, seat: number): Promise<SeatResponse> {
    const runtime = await this.load(sid);
    const participant = this.seated(runtime, pid);
    if (runtime.record.endedAtMs !== null) throw new HttpError(409, "session_ended");
    const holder = runtime.record.participants.find((other) => other.id !== pid && other.status === "active" && other.seat === seat);
    if (holder) throw new HttpError(409, "seat_taken");
    if (participant.seat !== seat) {
      participant.seat = seat;
      this.log(sid, `seat ${pid} ${seat}`);
      await this.persist(runtime);
      this.broadcastRoster(runtime);
    }
    return { participantId: pid, seat };
  }

  private addParticipant(runtime: SessionRuntime, name: string, host: boolean, status: "active" | "waiting", userAgent: string | null): ParticipantRecord {
    const at = this.now();
    const participant: ParticipantRecord = {
      id: `p${runtime.record.participants.length + 1}-${slugify(name)}`,
      name,
      host,
      status,
      ...(status === "waiting" ? { admitted: false } : {}),
      joinedAtMs: at,
      tokenSinceMs: Date.now(), // tokens keep the real clock
      leftAtMs: null,
      userAgent: userAgent ? userAgent.slice(0, 300) : null,
      consent: null,
    };
    runtime.record.participants.push(participant);
    if (status === "active") this.seatStudio(runtime, participant);
    runtime.lastSeen.set(participant.id, at);
    return participant;
  }

  /** One line per event the collector decides (take, join, admit, presence, finalize problems): what happened in a session is readable from the log. */
  private log(sid: string, line: string): void {
    console.info(`[session ${sid}] ${line}`);
  }

  private seen(runtime: SessionRuntime, pid: string): void {
    runtime.lastSeen.set(pid, this.now());
  }

  /** A participant known to the session, whatever their status. Counts as being seen. */
  private member(runtime: SessionRuntime, pid: string): ParticipantRecord {
    const found = runtime.record.participants.find((participant) => participant.id === pid);
    if (!found) throw new HttpError(403, "forbidden");
    this.seen(runtime, pid);
    return found;
  }

  /** What each status may do besides reading the view and listening to events: only `active` participants act in the session. */
  private assertSeated(participant: ParticipantRecord): void {
    if (participant.status === "active") return;
    if (participant.status === "waiting") throw new HttpError(403, "not_admitted");
    throw new HttpError(403, participant.status); // "removed" | "left"
  }

  private seated(runtime: SessionRuntime, pid: string): ParticipantRecord {
    const participant = this.member(runtime, pid);
    this.assertSeated(participant);
    return participant;
  }

  private hostOf(runtime: SessionRuntime, pid: string): ParticipantRecord {
    const participant = this.member(runtime, pid);
    if (!participant.host) throw new HttpError(403, "host_only");
    return participant;
  }

  private target(runtime: SessionRuntime, pid: string): ParticipantRecord {
    const found = runtime.record.participants.find((participant) => participant.id === pid);
    if (!found) throw new HttpError(404, "participant_not_found");
    return found;
  }

  private callAdmin(): CallAdmin {
    if (this.admin === null || this.config.call === null) throw new HttpError(503, "call_disabled");
    return this.admin;
  }

  private ownedTrack(runtime: SessionRuntime, pid: string, tid: string): TrackRecord {
    const caller = this.member(runtime, pid);
    if (caller.status === "waiting") throw new HttpError(403, "not_admitted");
    const track = runtime.record.tracks.find((candidate) => candidate.id === tid);
    if (!track) throw new HttpError(404, "track_not_found");
    if (track.pid !== pid) throw new HttpError(403, "forbidden");
    return track;
  }

  private actionResult(runtime: SessionRuntime, participant: ParticipantRecord): ParticipantActionResponse {
    return { participantId: participant.id, status: participant.status, seatsUsed: seatsUsed(runtime.record.participants) };
  }

  /** Marks the participant removed, tells them, closes their event streams and frees the seat. */
  private async expel(runtime: SessionRuntime, participant: ParticipantRecord): Promise<void> {
    participant.status = "removed";
    participant.leftAtMs = this.now();
    runtime.presence.delete(participant.id);
    await this.persist(runtime);
    this.sendTo(runtime, participant.id, { type: "you", status: "removed" });
    for (const res of runtime.streams.get(participant.id) ?? []) res.end();
    runtime.streams.delete(participant.id);
    this.broadcastRoster(runtime);
  }

  /** Frees the seats of participants who are gone without saying so (see `isAbandoned`). Called only when a seat is needed. */
  private releaseAbandonedSeats(runtime: SessionRuntime): void {
    const at = this.now();
    let freed = false;
    for (const participant of runtime.record.participants) {
      const facts = {
        hasTracks: runtime.record.tracks.some((track) => track.pid === participant.id),
        online: (runtime.streams.get(participant.id)?.size ?? 0) > 0,
        lastSeenMs: runtime.lastSeen.get(participant.id) ?? participant.joinedAtMs,
      };
      if (!isAbandoned(participant, facts, at)) continue;
      participant.status = "left";
      participant.leftAtMs = at;
      runtime.presence.delete(participant.id);
      freed = true;
    }
    if (freed) this.broadcastRoster(runtime);
  }

  private async takeChanged(runtime: SessionRuntime): Promise<TakeView> {
    await this.persist(runtime);
    const take = takeView(runtime.record);
    this.broadcast(runtime, { type: "take", take });
    this.onLiveTakesChanged?.();
    return take;
  }

  private hasRecentRemoval(ttlMs: number): boolean {
    const at = this.now();
    for (const runtime of this.sessions.values()) for (const removed of runtime.removedAt.values()) if (at - removed < ttlMs) return true;
    return false;
  }

  private startSweep(): void {
    if (this.sweepTimer !== null) return;
    this.sweepTimer = setInterval(() => void this.sweepRemoved(), this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  private stopSweep(): void {
    if (this.sweepTimer === null) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  /** The invite token never outlives its server-side invite: renewing it does not move `expiresAtMs`. */
  private inviteToken(sid: string, invite: InviteRecord): string {
    return issueToken(this.config.tokenSecret, { sid, role: "invite", iid: invite.id, exp: invite.expiresAtMs });
  }

  /**
   * The link the host's view carries: the latest invite. A session saved before invites were stored gets its first one here; a
   * used-up, revoked or expired invite is not replaced silently (the host asks for a new link), so the host still sees the dead link.
   */
  private hostInviteToken(record: SessionRecord): string {
    const latest = record.invites?.at(-1) ?? this.newInvite(record);
    return this.inviteToken(record.id, latest);
  }

  /**
   * Renewal never goes past the participant's absolute cap: `tokenSinceMs` (first issue, last revocation or claim) plus
   * TOKEN_MAX_LIFETIME_HOURS. A participant saved before the cap existed starts it at this issue (stored with the next save),
   * so an upgrade does not end the sign-ins of people who joined long ago.
   */
  private participantToken(sid: string, participant: ParticipantRecord): string {
    const now = Date.now();
    participant.tokenSinceMs ??= now;
    const cap = participant.tokenSinceMs + this.config.tokenMaxLifetimeMs;
    return issueToken(this.config.tokenSecret, {
      sid,
      role: "participant",
      pid: participant.id,
      host: participant.host,
      gen: participant.tokenGen ?? 0,
      exp: Math.min(now + this.config.tokenTtlMs, cap),
    });
  }

  /**
   * A token for the project's media and transcript URLs (media elements cannot send a header). It ends with the participant token
   * it was asked with, and at most MEDIA_TOKEN_TTL_MS from now; it carries the same generation, so revoking the participant ends it too.
   */
  mediaToken(sid: string, who: TokenClaims & { pid: string }): { mediaToken: string; expiresAtMs: number } {
    const expiresAtMs = Math.min(Date.now() + MEDIA_TOKEN_TTL_MS, who.exp);
    const mediaToken = issueToken(this.config.tokenSecret, { sid, role: "media", pid: who.pid, host: who.host, gen: who.gen ?? 0, exp: expiresAtMs });
    return { mediaToken, expiresAtMs };
  }

  private async trackRuntime(sid: string, track: TrackRecord): Promise<TrackRuntime> {
    const runtime = this.sessions.get(sid);
    if (!runtime) throw new HttpError(404, "session_not_found");
    const cached = runtime.tracks.get(track.id);
    if (cached) return cached;
    // Rebuild the byte count from the stored parts: each part is named by its offset,
    // so a restart of the collector loses nothing.
    const listed = await this.storage.list(partPrefix(sid, track.pid, track.id));
    let received = 0;
    for (const object of listed) {
      const name = object.key.slice(object.key.lastIndexOf("/") + 1);
      if (!PART_NAME.test(name) || Number(name) !== received) break;
      received += object.size;
    }
    const state = runtime.tracks.get(track.id) ?? { received, queue: Promise.resolve() };
    runtime.tracks.set(track.id, state);
    return state;
  }

  private markFinalized(track: TrackRecord, request: FinalizeRequest): void {
    track.finalized = {
      totalBytes: request.totalBytes,
      chunkCount: request.chunkCount,
      endClientMs: request.endClientMs,
      ...(request.lastSampleClientMs === undefined || request.lastSampleClientMs === null ? {} : { lastSampleClientMs: request.lastSampleClientMs }),
      endReason: request.endReason,
      clockSamples: request.clockSamples,
      markers: request.markers,
      atMs: this.now(),
    };
  }


  /** The roster one participant sees: the active ones, and the lobby too for the host. Nothing for someone who is not in the session (a stranger in the lobby must not read who is talking). */
  private rosterFor(runtime: SessionRuntime, viewer: ParticipantRecord): RosterEntry[] {
    if (viewer.status !== "active") return [];
    return runtime.record.participants
      .filter((participant) => participant.status === "active" || (participant.status === "waiting" && viewer.host))
      .map((participant) => {
        const presence = runtime.presence.get(participant.id);
        return {
          participantId: participant.id,
          name: participant.name,
          host: participant.host,
          online: (runtime.streams.get(participant.id)?.size ?? 0) > 0,
          status: participant.status,
          state: presence?.state ?? "idle",
          kinds: presence?.kinds ?? [],
          ...(presence?.callOnly ? { callOnly: true } : {}),
          ...(presence?.micState ? { micState: presence.micState } : {}),
          ...(participant.status === "active" && participant.seat !== undefined ? { seat: participant.seat } : {}),
          ...(presence?.studioFallback ? { studioFallback: presence.studioFallback } : {}),
        };
      });
  }

  private broadcastRoster(runtime: SessionRuntime): void {
    this.broadcast(runtime, { type: "roster", roster: [] }); // the placeholder list is replaced by each recipient's own
  }

  /** `ended` reaches every connected participant; the other shared events only the active ones (a `roster` is built for each recipient). */
  private broadcast(runtime: SessionRuntime, event: Exclude<ServerEvent, { type: "you" }>): void {
    for (const [pid, set] of runtime.streams) {
      const viewer = runtime.record.participants.find((participant) => participant.id === pid);
      if (!viewer || (event.type !== "ended" && viewer.status !== "active")) continue;
      const personal = event.type === "roster" ? { type: "roster" as const, roster: this.rosterFor(runtime, viewer) } : event;
      for (const res of set) this.send(res, personal);
    }
  }

  private sendTo(runtime: SessionRuntime, pid: string, event: ServerEvent): void {
    for (const res of runtime.streams.get(pid) ?? []) this.send(res, event);
  }

  private send(res: ServerResponse, event: ServerEvent): void {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  /** Remuxes every finalized track once the session has ended; runs one ffmpeg at a time. */
  private scheduleRemux(runtime: SessionRuntime): void {
    const { record } = runtime;
    if (record.endedAtMs === null) return;
    for (const track of record.tracks) {
      if (!track.finalized || track.output || this.remuxing.has(track.id)) continue;
      this.remuxing.add(track.id);
      this.remuxChain = this.remuxChain.then(() => this.remuxOne(runtime, track)).catch(() => undefined);
    }
  }

  private async remuxOne(runtime: SessionRuntime, track: TrackRecord): Promise<void> {
    const sid = runtime.record.id;
    const extension = recordingExtension(track.mime);
    const file = track.segment === 1 ? `${track.kind}.${extension}` : `${track.kind}-${track.segment}.${extension}`;
    try {
      const listed = await this.storage.list(partPrefix(sid, track.pid, track.id));
      const keys: string[] = [];
      let expected = 0;
      for (const object of listed) {
        const name = object.key.slice(object.key.lastIndexOf("/") + 1);
        if (!PART_NAME.test(name) || Number(name) !== expected) break;
        keys.push(object.key);
        expected += object.size;
      }
      const result = await remuxTrack(this.storage, keys, `session/${sid}/${track.pid}/${file}`, {
        ffmpegPath: this.config.ffmpegPath,
        ffprobePath: this.config.ffprobePath,
      });
      track.output = { status: "ok", file, bytes: result.bytes, durationSec: result.durationSec };
    } catch (error) {
      this.onRemuxFailed?.();
      this.log(sid, `finalize ${track.id} remux failed: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
      track.output = { status: "failed", file, bytes: 0, durationSec: null, error: error instanceof Error ? error.message.slice(0, 300) : "remux failed" };
    } finally {
      this.remuxing.delete(track.id);
    }
    await this.persist(runtime);
    const manifest = await this.manifest(sid);
    await this.storage.put(`session/${sid}/manifest.json`, Buffer.from(JSON.stringify(manifest, null, 2)));
    this.onTrackRemuxed?.(sid);
  }
}

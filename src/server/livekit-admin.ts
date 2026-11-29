import type { Clock } from "./clock.js";
import { issueAdminToken, livekitOrigins, type LivekitSettings } from "./livekit.js";

/** Whether a participant of the call has a microphone published and whether it is muted. */
export interface CallParticipantInfo {
  identity: string;
  microphone: "none" | "live" | "muted";
}

/** What the collector may do to the call. LiveKit is not the authority on who is in the session: the collector is. */
export interface CallAdmin {
  listParticipants(room: string): Promise<CallParticipantInfo[]>;
  /** Asks LiveKit to mute the participant's published microphone; true when a live microphone was muted. A person who is not in the room has nothing to mute (false). */
  muteMicrophone(room: string, identity: string): Promise<boolean>;
  /** Removes the participant from the room; a person who is not there is already removed (no error). */
  removeParticipant(room: string, identity: string): Promise<void>;
}

/** The media server did not answer or refused (network, timeout, 5xx, bad credentials). */
export class CallAdminError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly twirpCode: string | null = null,
  ) {
    super(message);
  }
}

const SERVICE = "/twirp/livekit.RoomService/";
const DEFAULT_TIMEOUT_MS = 5000;

interface WireTrack {
  sid?: string;
  type?: string | number;
  source?: string | number;
  muted?: boolean;
}
interface WireParticipant {
  identity?: string;
  tracks?: WireTrack[];
}

// protojson prints enum names; accept the numbers too (TrackSource.MICROPHONE = 2).
const isMicrophone = (track: WireTrack): boolean => track.source === "MICROPHONE" || track.source === 2;

function microphoneOf(participant: WireParticipant): CallParticipantInfo["microphone"] {
  const microphones = (participant.tracks ?? []).filter(isMicrophone);
  if (microphones.length === 0) return "none";
  return microphones.some((track) => track.muted !== true) ? "live" : "muted";
}

export interface LivekitAdminOptions {
  now?: Clock;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * LiveKit's room service over Twirp JSON (`POST <origin>/twirp/livekit.RoomService/<Method>`), authorised by a per-request
 * `roomAdmin` JWT made from the same key pair as the call tokens. The origin is the https (or localhost http) twin of LIVEKIT_URL.
 */
export class LivekitAdmin implements CallAdmin {
  private readonly origin: string;
  private readonly now: Clock;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly settings: LivekitSettings,
    options: LivekitAdminOptions = {},
  ) {
    const origins = livekitOrigins(settings.url);
    if (origins === null) throw new Error("LIVEKIT_URL is not a usable LiveKit origin");
    this.origin = origins.http;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async listParticipants(room: string): Promise<CallParticipantInfo[]> {
    const reply = await this.call<{ participants?: WireParticipant[] }>("ListParticipants", room, { room });
    if (reply === null) return [];
    return (reply.participants ?? []).flatMap((participant) => (participant.identity ? [{ identity: participant.identity, microphone: microphoneOf(participant) }] : []));
  }

  async muteMicrophone(room: string, identity: string): Promise<boolean> {
    const reply = await this.call<WireParticipant>("GetParticipant", room, { room, identity });
    if (reply === null) return false;
    const live = (reply.tracks ?? []).filter((track) => isMicrophone(track) && track.muted !== true && track.sid);
    for (const track of live) await this.call("MutePublishedTrack", room, { room, identity, trackSid: track.sid, muted: true });
    return live.length > 0;
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    await this.call("RemoveParticipant", room, { room, identity });
  }

  /** Returns the parsed reply, or null when the room or participant does not exist (Twirp `not_found`). */
  private async call<T>(method: string, room: string, body: Record<string, unknown>): Promise<T | null> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}${SERVICE}${method}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueAdminToken(this.settings, room, this.now())}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new CallAdminError(`${method}: ${error instanceof Error ? error.message : "request failed"}`);
    }
    const text = await response.text().catch(() => "");
    if (response.ok) return (text ? JSON.parse(text) : {}) as T;
    let code: string | null = null;
    try {
      const parsed = JSON.parse(text) as { code?: unknown };
      code = typeof parsed.code === "string" ? parsed.code : null;
    } catch {
      // not a Twirp error body (a proxy page, for example)
    }
    if (code === "not_found") return null;
    throw new CallAdminError(`${method} answered ${response.status}${code ? ` ${code}` : ""}`, response.status, code);
  }
}

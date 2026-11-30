// Types and constants shared by the collector and the web client.

export const APP_NAME = "syncrecord";
/** Seats: participants that are `active` at the same time. A seat is freed when a participant leaves or is removed. */
export const MAX_PARTICIPANTS = 4;
/** People waiting in the lobby at the same time (they hold no seat). */
export const MAX_WAITING = 8;
/** Joins ever accepted by one session, rejoins from a cleared browser included: bounds what a leaked invite link can do. */
export const MAX_JOINS_PER_SESSION = 24;
export const MANIFEST_SCHEMA_VERSION = 1;
/**
 * The basis of a recording, stored in the manifest per participant. There is no consent click in the app: the guest is told by the
 * invite link, and joining after reading it is the basis ("link notice").
 */
export const CONSENT_VERSION = "2026-12-link-notice";

export const TRACK_KINDS = ["audio", "camera", "screen"] as const;
export type TrackKind = (typeof TRACK_KINDS)[number];

export type PresenceState = "idle" | "ready" | "recording" | "stopped";

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{5,63}$/;

export interface ClockSample {
  /** Client clock (performance.timeOrigin + performance.now()) when the sample finished, in ms. */
  atClientMs: number;
  /** serverTimeMs - clientTimeMs, in ms. */
  offsetMs: number;
  rttMs: number;
}

export const MARKER_KINDS = ["start-beep", "host-beep", "highlight"] as const;
export type MarkerKind = (typeof MARKER_KINDS)[number];

export interface MarkerRecord {
  id: string;
  /** Beeps are sync marks; a highlight is a moment a participant flagged while recording (key M or the button). */
  kind: MarkerKind;
  /** Client clock instant at which the beep was scheduled to start playing, or at which the highlight was flagged, in ms. */
  atClientMs: number;
  /** Output latency of a beep; null for a highlight. */
  outputLatencyMs: number | null;
}

/**
 * waiting: joined through the invite link, held in the lobby until the host admits them (no seat, no call, no recording).
 * active: holds a seat. left / removed: seat freed; the tracks they already recorded stay in the session.
 */
export type ParticipantStatus = "waiting" | "active" | "left" | "removed";

export interface RosterEntry {
  participantId: string;
  name: string;
  host: boolean;
  online: boolean;
  /** The roster lists `waiting` and `active` participants only, and `waiting` ones only to the host. */
  status: ParticipantStatus;
  state: PresenceState;
  kinds: TrackKind[];
  /** `true` when the participant only takes part in the conversation: their device cannot record; such a participant never records and the host's UI shows `call only`. */
  callOnly?: boolean;
  /** Set while this participant's microphone is not being recorded during a take and the client is bringing it back or has given up. */
  micState?: MicState;
}

/** Host controlled switches of a session. */
export interface SessionSettings {
  /** New joins wait in the lobby until the host admits them. */
  lobby: boolean;
  /** No new joins at all (existing participants can still come back). */
  locked: boolean;
  /** The host's client starts the first take by itself as soon as a second person is in the call. */
  autoTake: boolean;
}

/**
 * A take is one recording run of the whole session, started and stopped by the host. Between takes the conversation goes on.
 * `number` counts the takes started so far (0 before the first one); `takeId` is `take-<number>` while recording, else null.
 */
export type TakeState = "idle" | "recording";
export interface TakeView {
  number: number;
  state: TakeState;
  takeId: string | null;
  /** Server clock instant the running take was started at; null while idle. */
  startedAtServerMs: number | null;
  /** Server clock instant the last take ended at; null before the first take ended. */
  endedAtServerMs: number | null;
}

export interface SessionView {
  sessionId: string;
  ended: boolean;
  /** Seats (see MAX_PARTICIPANTS) and how many are taken. */
  maxParticipants: number;
  seatsUsed: number;
  /**
   * `admitted`: this participant held a seat at some point (the host and everybody the host let in, or who joined without a lobby).
   * False for somebody who is in the lobby or never got out of it (left the lobby, or was denied): such a person has nothing in the session.
   */
  you: { participantId: string; host: boolean; status: ParticipantStatus; admitted: boolean };
  settings: SessionSettings;
  take: TakeView;
  roster: RosterEntry[];
  /** True when the collector has a LiveKit server configured: the page then offers the call. */
  callEnabled: boolean;
  /** A fresh token with a new expiry for the caller (sliding expiry: every visit renews it). */
  renewedToken: string;
  /** Host only: a fresh invite token with a new expiry, so the invite link shown to the host never goes stale while the host keeps the page open. */
  renewedInviteToken?: string;
}

export interface CreateSessionRequest {
  name: string;
  createKey?: string;
}
export interface CreateSessionResponse {
  sessionId: string;
  participantId: string;
  participantToken: string;
  inviteToken: string;
}
export interface JoinRequest {
  name: string;
}
/** What somebody who holds an invite link may know before they join: whether they will wait in a lobby. */
export interface JoinInfoResponse {
  lobby: boolean;
}
export interface JoinResponse {
  sessionId: string;
  participantId: string;
  participantToken: string;
  /** `waiting` when the session has a lobby: the participant is not in the session until the host admits them. */
  status: ParticipantStatus;
}

export const CLAIM_MINUTES = 5;

export interface ClaimLinkResponse {
  claimToken: string;
  expiresAtMs: number;
}

export interface ClaimResponse extends JoinResponse {
  name: string;
}

/** Credentials of one participant for the in-product call (LiveKit). The token is short-lived: ask again to reconnect. */
export interface CallTokenResponse {
  /** Signalling URL of the LiveKit server. */
  url: string;
  token: string;
  /** Expiry of the token, ms since the epoch. */
  expiresAtMs: number;
  /** The LiveKit room of this session. */
  room: string;
  /** The participant's LiveKit identity: their SyncRecord participant id. */
  identity: string;
  host: boolean;
}

export interface ClockResponse {
  serverRecvMs: number;
  serverSendMs: number;
}

export interface StatusRequest {
  state: PresenceState;
  kinds: TrackKind[];
  consentVersion?: string;
  micState?: MicState;
  /** `true` when the participant only takes part in the conversation: their device cannot record; such a participant never records and the host's UI shows `call only`. */
  callOnly?: boolean;
}

export interface DeclareTrackRequest {
  trackId: string;
  kind: TrackKind;
  mime: string;
  settings: Record<string, number | string | boolean | null>;
  /** Client clock instant of the recorder "start" event, in ms. */
  startClientMs: number;
  /** Client clock instant when MediaRecorder.start() was called, in ms. */
  startCallClientMs: number;
  /** Best clock offset (serverTimeMs - clientTimeMs) known at the start, in ms. */
  offsetMs: number;
  rttMs: number;
  clockSamples: ClockSample[];
  /** What made this recorder start; absent from clients that predate it. */
  startedBy?: StartReason;
  /** The take (its number) the recorder started in; absent outside a take. */
  take?: number;
}

export interface TrackStateResponse {
  trackId: string;
  received: number;
  finalized: boolean;
}

export interface UploadResponse {
  received: number;
}
export interface OffsetGapResponse {
  error: "offset_gap";
  received: number;
}

/**
 * Why a track ended. `takeStopped`: the host stopped the take for everyone. `removed`: the host removed the participant
 * (what was recorded so far is still uploaded and kept).
 */
export type EndReason = "stopped" | "takeStopped" | "removed" | "trackEnded" | "trackMuted" | "stalled" | "micChanged" | "sessionEnded" | "crash" | "forced" | "error";

/**
 * What made a recorder start: `take` (the participant was ready when the take began, or became ready during it), `manual` (the Start
 * button), `recovery` (a microphone re-acquired after its track ended or was muted, or after a start that failed), `share` (a screen share
 * began during a take).
 */
export const START_REASONS = ["take", "manual", "recovery", "share"] as const;
export type StartReason = (typeof START_REASONS)[number];

/** Why a microphone stopped being recorded, or why a recording of it was tried again. */
export const CAPTURE_TRIGGERS = ["trackEnded", "trackMuted", "stalled", "startFailed", "deviceChange", "manual"] as const;
export type CaptureTrigger = (typeof CAPTURE_TRIGGERS)[number];

/**
 * One step of keeping a microphone recorded, reported by the participant's client (no audio, no device names, only what happened and when).
 * `lost`: the recorded microphone stopped delivering (or never started). `reacquire`: one attempt to open the microphone again and record it as a
 * new segment; `result` says how it went (`gaveUp`: the retries of this loss are used up, the participant has to pick a microphone).
 */
export const CAPTURE_EVENT_KINDS = ["lost", "reacquire", "permission", "trackMute", "trackUnmute", "trackEnded", "stalled", "deviceChange", "autoStart"] as const;
export type CaptureEventKind = (typeof CAPTURE_EVENT_KINDS)[number];

export interface CaptureEvent {
  /** Unique per participant; a repeated report of the same event is ignored. */
  id: string;
  /** Client clock instant, in ms. */
  atClientMs: number;
  /** Best known clock offset (serverTimeMs - clientTimeMs) at that instant, in ms. */
  offsetMs: number;
  event: CaptureEventKind;
  /** `lost` and `reacquire` only. */
  trigger?: CaptureTrigger;
  /** `reacquire` only: 1-based number of the attempt within this loss. */
  attempt?: number;
  /** `reacquire` only: the same device as before, the browser's default, or the one the participant picked. */
  device?: "same" | "default" | "chosen";
  /** `reacquire`: how the attempt went. `permission`: `ok` or `failed` (with the error name). */
  result?: "ok" | "failed" | "gaveUp";
  /** `autoStart` only: the decision of the take follower on this device (`start`, or `wait` with what is `missing`). */
  decision?: "start" | "wait";
  /** `autoStart` only: what the device still needs before it can record (setup step names, e.g. `mic`). */
  missing?: string[];
  /** `deviceChange` only: how many microphones the browser lists after the change. */
  microphones?: number;
  /** The name of the error of a failed attempt (e.g. `NotReadableError`), never a message. */
  error?: string;
}

/** Most capture events kept per participant: a flapping device must not grow the session record without bound. */
export const MAX_CAPTURE_EVENTS = 200;

export interface CaptureEventsRequest {
  events: CaptureEvent[];
}

/** A participant's microphone is being brought back (`retrying`) or could not be (`failed`: they have to act). Absent while it is recorded as it should be. */
export type MicState = "retrying" | "failed";

export interface FinalizeRequest {
  totalBytes: number;
  chunkCount: number;
  endClientMs: number | null;
  /** Client clock instant of the last chunk of audio that arrived before the stop was asked for; absent from older clients. */
  lastSampleClientMs?: number | null;
  endReason: EndReason;
  clockSamples: ClockSample[];
  markers: MarkerRecord[];
}

export interface MarkerEvent {
  id: string;
  atServerMs: number;
}

/** `you` is sent to one participant only; every other event goes to all connected participants (`roster` is built per recipient). */
export type ServerEvent =
  | { type: "roster"; roster: RosterEntry[] }
  | { type: "marker"; marker: MarkerEvent }
  | { type: "settings"; settings: SessionSettings }
  | { type: "take"; take: TakeView }
  | { type: "you"; status: ParticipantStatus }
  | { type: "ended" };

// ---- host controls (all need the host token) ----------------------------------

export interface UpdateSettingsRequest {
  lobby?: boolean;
  locked?: boolean;
  autoTake?: boolean;
}
export interface SettingsResponse {
  settings: SessionSettings;
}
export interface TakeResponse {
  take: TakeView;
}
/** Why a single mute did nothing: the person is not in the conversation, or their microphone is not live (muted already, or none published). */
export type MuteSkipped = "not_in_call" | "mic_off";

/**
 * `participants/:pid/mute` and `participants/mute-all`: the microphones the server asked LiveKit to mute (a participant can unmute again).
 * `skipped` is present on a single mute that muted nobody, and says why.
 */
export interface MuteResponse {
  muted: string[];
  skipped?: MuteSkipped;
}
export interface ParticipantActionResponse {
  participantId: string;
  status: ParticipantStatus;
  seatsUsed: number;
}

export type TrackOutputStatus = "receiving" | "pending" | "ok" | "failed";

export interface ManifestTrack {
  trackId: string;
  kind: TrackKind;
  segment: number;
  /** Path relative to the participant directory, e.g. "audio.webm". Null until remuxed. */
  file: string | null;
  mime: string;
  settings: Record<string, number | string | boolean | null>;
  startCallClientMs: number;
  startClientMs: number;
  startServerMsEstimated: number;
  clock: {
    convention: "serverTimeMs = clientTimeMs + offsetMs";
    offsetMs: number;
    rttMs: number;
    /** Half the round trip of the chosen sample; null when the handshake could not run before the start. */
    uncertaintyMs: number | null;
    samples: ClockSample[];
  };
  markers: (MarkerRecord & { atServerMsEstimated: number })[];
  endClientMs: number | null;
  endReason: EndReason | null;
  /** What made the recorder start; absent for tracks declared by a client that did not say. */
  startedBy?: StartReason;
  /** The take the recorder started in, when the client said. */
  take?: number;
  /** Last chunk that arrived, on the client clock; with `endClientMs` (the wall time of the stop) it shows a stall before the end. */
  lastSampleClientMs?: number | null;
  bytesReceived: number;
  chunkCount: number | null;
  durationSec: number | null;
  status: TrackOutputStatus;
  error: string | null;
}

/** A `CaptureEvent` as the manifest keeps it, with its instant on the server clock. */
export interface ManifestCaptureEvent extends Omit<CaptureEvent, "offsetMs"> {
  atServerMsEstimated: number;
}

export interface ManifestParticipant {
  participantId: string;
  displayName: string;
  host: boolean;
  joinedAtServerMs: number;
  /** When the host let the participant in from the lobby; absent for one who never waited there. */
  admittedAtServerMs?: number;
  consent: { version: string; atServerMs: number } | null;
  userAgent: string | null;
  tracks: ManifestTrack[];
  /**
   * Microphone losses and re-acquire attempts, in order: with the tracks (start, end, end reason, `startedBy`) and `joinedAtServerMs`
   * they explain a short track without any audio. Absent when nothing happened. Additive: schemaVersion stays 1.
   */
  capture?: ManifestCaptureEvent[];
  /** Why the participant is not in the session any more; absent while they are. Additive: schemaVersion stays 1. */
  status?: "left" | "removed";
}

/** One recording run the host started and stopped (additive field of the manifest). */
export interface ManifestTake {
  number: number;
  startedAtServerMs: number;
  /** Null while the take is still running (a manifest read during the take). */
  endedAtServerMs: number | null;
}

export interface Manifest {
  schemaVersion: number;
  app: { name: string; version: string };
  sessionId: string;
  createdAtServerMs: number;
  endedAtServerMs: number | null;
  participants: ManifestParticipant[];
  /** Takes in order. Absent in manifests written before host-controlled takes. */
  takes?: ManifestTake[];
}

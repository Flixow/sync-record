import type {
  CallTokenResponse,
  CaptureEvent,
  CaptureEventsRequest,
  ClaimLinkResponse,
  ClaimResponse,
  ClockResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  DeclareTrackRequest,
  FinalizeRequest,
  JoinInfoResponse,
  JoinResponse,
  Manifest,
  MarkerEvent,
  MuteResponse,
  ParticipantActionResponse,
  SeatResponse,
  SessionView,
  SettingsResponse,
  StatusRequest,
  TakeResponse,
  TrackStateResponse,
  UpdateSettingsRequest,
  UploadResponse,
} from "../../shared/protocol.js";

/** Refusal codes that say where the participant stands: any call of a participant may answer with one of them. */
export const MEMBERSHIP_CODES = ["not_admitted", "removed", "left"] as const;
export type MembershipCode = (typeof MEMBERSHIP_CODES)[number];

export function membershipCode(error: unknown): MembershipCode | null {
  if (!(error instanceof ApiError) || error.status !== 403) return null;
  return MEMBERSHIP_CODES.find((code) => code === error.code) ?? null;
}

const UPLOAD_BASE_TIMEOUT_MS = 30_000;
const SLOWEST_UPLOAD_BYTES_PER_SECOND = 32 * 1024;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: Record<string, unknown>,
  ) {
    super(code);
  }
}

export interface PublicConfig {
  createKeyRequired: boolean;
  maxParticipants: number;
  version: string;
}

function parseObject(text: string): Record<string, unknown> {
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function call<T>(
  method: string,
  path: string,
  options: { token?: string; json?: unknown; body?: ArrayBuffer; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.body) {
    body = options.body;
  }
  // A stalled connection must fail (and be retried) instead of hanging forever.
  const response = await fetch(path, { method, headers, body, signal: AbortSignal.timeout(options.timeoutMs ?? 30_000) });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const parsed = parseObject(text);
  if (!response.ok) throw new ApiError(response.status, String(parsed.error ?? "request_failed"), parsed);
  return parsed as T;
}

export const publicApi = {
  config: () => call<PublicConfig>("GET", "/api/config"),
  createSession: (request: CreateSessionRequest) => call<CreateSessionResponse>("POST", "/api/sessions", { json: request }),
  join: (sid: string, inviteToken: string, name: string) =>
    call<JoinResponse>("POST", `/api/sessions/${sid}/join`, { token: inviteToken, json: { name } }),
  joinInfo: (sid: string, inviteToken: string) => call<JoinInfoResponse>("GET", `/api/sessions/${sid}/join-info`, { token: inviteToken }),
  claim: (sid: string, claimToken: string) => call<ClaimResponse>("POST", `/api/sessions/${sid}/claim`, { token: claimToken, json: {} }),
};

/** API of one joined participant. */
export class SessionApi {
  constructor(
    readonly sid: string,
    public token: string,
    /** Called when any call is refused with `not_admitted`, `removed` or `left`: the participant's place in the session is not what the page assumed. */
    private readonly onMembership?: (code: MembershipCode) => void,
  ) {}

  private path(suffix = ""): string {
    return `/api/sessions/${this.sid}${suffix}`;
  }

  view = () => this.call<SessionView>("GET", this.path(), { token: this.token });
  claimLink = () => this.call<ClaimLinkResponse>("POST", this.path("/claim-links"), { token: this.token, json: {} });
  callToken = () => this.call<CallTokenResponse>("POST", this.path("/call-token"), { token: this.token, json: {} });
  clock = () => this.call<ClockResponse>("POST", this.path("/clock"), { token: this.token, timeoutMs: 4000 });
  status = (request: StatusRequest) => this.call<void>("POST", this.path("/status"), { token: this.token, json: request });
  captureEvents = (events: CaptureEvent[]) => this.call<void>("POST", this.path("/capture-events"), { token: this.token, json: { events } satisfies CaptureEventsRequest });
  marker = () => this.call<MarkerEvent>("POST", this.path("/markers"), { token: this.token, json: {} });
  end = (force: boolean) => this.call<Manifest>("POST", this.path("/end"), { token: this.token, json: { force } });
  manifest = () => this.call<Manifest>("GET", this.path("/manifest"), { token: this.token });
  declare = (request: DeclareTrackRequest) => this.call<TrackStateResponse>("POST", this.path("/tracks"), { token: this.token, json: request });
  trackState = (tid: string) => this.call<TrackStateResponse>("GET", this.path(`/tracks/${tid}`), { token: this.token });
  upload = (tid: string, offset: number, body: ArrayBuffer, sha256: string) =>
    this.call<UploadResponse>("PUT", this.path(`/tracks/${tid}/data?offset=${offset}`), {
      token: this.token,
      body,
      headers: { "x-sha256": sha256, "content-type": "application/octet-stream" },
      timeoutMs: Math.ceil(UPLOAD_BASE_TIMEOUT_MS + (body.byteLength / SLOWEST_UPLOAD_BYTES_PER_SECOND) * 1000), // AbortSignal.timeout wants whole milliseconds
    });
  finalize = (tid: string, request: FinalizeRequest) =>
    this.call<TrackStateResponse>("POST", this.path(`/tracks/${tid}/finalize`), { token: this.token, json: request });

  // ---- session membership and host controls (see the API table of ADR 0001) ----

  /** The participant leaves the session: their seat is freed, what they recorded stays. */
  leave = () => this.call<void>("POST", this.path("/leave"), { token: this.token, json: {} });
  /** A participant who left (or whose seat was released as abandoned) takes a seat again: the answer carries a fresh token. */
  rejoin = () => this.call<JoinResponse>("POST", this.path("/rejoin"), { token: this.token, json: {} });
  updateSettings = (request: UpdateSettingsRequest) => this.call<SettingsResponse>("PATCH", this.path("/settings"), { token: this.token, json: request });
  /** The participant's own pick of a studio seat; a seat somebody else holds is refused with `seat_taken`. */
  setSeat = (seat: number) => this.call<SeatResponse>("POST", this.path("/seat"), { token: this.token, json: { seat } });
  takeStart = () => this.call<TakeResponse>("POST", this.path("/take/start"), { token: this.token, json: {} });
  takeStop = () => this.call<TakeResponse>("POST", this.path("/take/stop"), { token: this.token, json: {} });
  admit = (participantId: string) => this.call<ParticipantActionResponse>("POST", this.participantPath(participantId, "admit"), { token: this.token, json: {} });
  deny = (participantId: string) => this.call<ParticipantActionResponse>("POST", this.participantPath(participantId, "deny"), { token: this.token, json: {} });
  remove = (participantId: string) => this.call<ParticipantActionResponse>("POST", this.participantPath(participantId, "remove"), { token: this.token, json: {} });
  revoke = (participantId: string) => this.call<ParticipantActionResponse>("POST", this.participantPath(participantId, "revoke"), { token: this.token, json: {} });
  /** Host: revokes every invite link of the session and returns a new one. */
  revokeInvite = () => this.call<{ inviteToken: string }>("POST", this.path("/invite/revoke"), { token: this.token, json: {} });
  mute = (participantId: string) => this.call<MuteResponse>("POST", this.participantPath(participantId, "mute"), { token: this.token, json: {} });
  muteAll = () => this.call<MuteResponse>("POST", this.path("/participants/mute-all"), { token: this.token, json: {} });
  /** A short-lived token for the project's media and transcript URLs, so the participant token never goes into one. */
  mediaToken = () => this.call<{ mediaToken: string; expiresAtMs: number }>("POST", this.path("/media-token"), { token: this.token, json: {} });

  /** Every call of a participant goes through here: a refusal that says where they stand (lobby, removed, left) is reported to `onMembership` before it is thrown. */
  private async call<T>(method: string, path: string, options: Parameters<typeof call>[2]): Promise<T> {
    try {
      return await call<T>(method, path, options);
    } catch (error) {
      const code = membershipCode(error);
      if (code) this.onMembership?.(code);
      throw error;
    }
  }

  private participantPath(participantId: string, action: string): string {
    return this.path(`/participants/${encodeURIComponent(participantId)}/${action}`);
  }

  /** The event stream authenticates with a query parameter because EventSource cannot set headers. */
  eventsUrl(): string {
    return this.path(`/events?token=${encodeURIComponent(this.token)}`);
  }
}

// ---- credentials kept in this browser ------------------------------------

export interface StoredCredentials {
  participantId: string;
  participantToken: string;
  name: string;
  host: boolean;
  inviteToken?: string;
}

const key = (sid: string): string => `syncrecord.session.${sid}`;

export function loadCredentials(sid: string): StoredCredentials | null {
  try {
    const raw = localStorage.getItem(key(sid));
    return raw ? (JSON.parse(raw) as StoredCredentials) : null;
  } catch {
    return null;
  }
}

export function saveCredentials(sid: string, credentials: StoredCredentials): void {
  localStorage.setItem(key(sid), JSON.stringify(credentials));
}

export function forgetCredentials(sid: string): void {
  localStorage.removeItem(key(sid));
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

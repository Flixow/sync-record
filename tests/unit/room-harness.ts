// A Room in node: fake browser globals, a fake collector behind `fetch`, fake media, recorders and LiveKit. Only the edges are
// fake; the room, the uploader, the call, the take controller and the policies are the real code.

import { vi } from "vitest";
import type { StudioEngineFactory } from "../../src/web/lib/studio-pipeline.js";
import type { CaptureEvent, EndReason, Manifest, ParticipantStatus, RosterEntry, ServerEvent, SessionSettings, SessionView, TakeView, TrackKind } from "../../src/shared/protocol.js";
import type { LocalRecording } from "../../src/web/lib/opfs.js";
import type { PrejoinChoice } from "../../src/web/lib/prejoin.js";
import type { RecorderInit } from "../../src/web/lib/recorder.js";
import type { PeakDetail, PeakSource } from "../../src/web/lib/level-monitor.js";
import { Room } from "../../src/web/lib/room.js";
import type { EventStreamLike, RecorderLike, RoomEnv } from "../../src/web/lib/room-env.js";
import type * as LiveKit from "livekit-client";

// ---- media ---------------------------------------------------------------------

let trackSeq = 0;
export class FakeTrack {
  readonly id = `track-${(trackSeq += 1)}`;
  readyState: "live" | "ended" = "live";
  readonly clones: FakeTrack[] = [];
  contentHint = "";
  private readonly listeners: (() => void)[] = [];
  constructor(
    readonly kind: "audio" | "video",
    private readonly settings: MediaTrackSettings = {},
  ) {}
  getSettings(): MediaTrackSettings {
    return this.settings;
  }
  clone(): FakeTrack {
    const clone = new FakeTrack(this.kind, this.settings);
    this.clones.push(clone);
    return clone;
  }
  addEventListener(type: string, listener: () => void): void {
    if (type === "ended") this.listeners.push(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    if (type !== "ended") return;
    const index = this.listeners.indexOf(listener);
    if (index >= 0) this.listeners.splice(index, 1);
  }
  stop(): void {
    this.readyState = "ended";
  }
  /** The device or the browser ended the track (unplugged, "Stop sharing"). */
  end(): void {
    this.readyState = "ended";
    for (const listener of this.listeners) listener();
    for (const clone of this.clones) clone.end();
  }
}

export class FakeStream {
  constructor(private readonly tracks: FakeTrack[] = []) {}
  getTracks(): FakeTrack[] {
    return this.tracks;
  }
  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((track) => track.kind === "audio");
  }
  getVideoTracks(): FakeTrack[] {
    return this.tracks.filter((track) => track.kind === "video");
  }
}
const asStream = (stream: FakeStream): MediaStream => stream as unknown as MediaStream;

// ---- recordings and recorders ---------------------------------------------------

export class FakeRecording {
  private readonly changes = new Set<() => void>();
  private waiters: (() => void)[] = [];
  readonly bytes: Uint8Array<ArrayBuffer>;
  constructor(
    readonly meta: Record<string, unknown> & { state: "recording" | "stopped"; complete: boolean; declared: boolean; trackId: string; recordingId: string; markers: unknown[]; clockSamples: unknown[] },
    size: number,
  ) {
    this.bytes = new Uint8Array(new ArrayBuffer(size)).fill(7);
  }
  get totalBytes(): number {
    return this.bytes.byteLength;
  }
  get chunkCount(): number {
    return 1;
  }
  /** Nothing is released or held here: the fake keeps every byte. */
  readonly releasedBytes = 0;
  readonly heldBytes = 0;
  readonly writeError = null;
  get localBytes(): number {
    return this.bytes.byteLength;
  }
  async read(offset: number, max: number): Promise<Blob> {
    return new Blob([this.bytes.slice(offset, offset + max)]);
  }
  async flush(): Promise<void> {}
  async saveMeta(): Promise<boolean> {
    return true;
  }
  async release(): Promise<void> {}
  onChange(listener: () => void): () => void {
    this.changes.add(listener);
    return () => this.changes.delete(listener);
  }
  nextChange(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  fireChange(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
    for (const listener of this.changes) listener();
  }
  async remove(): Promise<void> {}
  async toBlob(): Promise<Blob> {
    return new Blob([this.bytes]);
  }
}

/** Ends the tracks of a recorder's stream the way an unplugged device does. */
export function endTracks(recorder: { init: RecorderInit }): void {
  for (const track of recorder.init.stream.getTracks()) if (track instanceof FakeTrack) track.end();
}

export class FakeRecorder implements RecorderLike {
  readonly recording: LocalRecording;
  active = true;
  endReason: EndReason | null = null;
  constructor(
    readonly init: RecorderInit,
    size: number,
  ) {
    const fake = new FakeRecording(
      {
        version: 1,
        recordingId: `rec-${init.kind}-${Math.random().toString(36).slice(2, 8)}`,
        sessionId: init.sessionId,
        participantId: init.participantId,
        trackId: `trk-${init.kind}-${Math.random().toString(36).slice(2, 8)}`,
        kind: init.kind,
        mime: "video/webm",
        settings: init.settings,
        startedBy: init.startedBy,
        ...(init.take === undefined ? {} : { take: init.take }),
        startCallClientMs: 1,
        startClientMs: 1,
        offsetMs: init.clock.offsetMs,
        rttMs: init.clock.rttMs,
        declareSamples: init.clockSamples,
        state: "recording",
        endClientMs: null,
        endReason: null,
        complete: false,
        declared: false,
        clockSamples: [],
        markers: [],
      },
      size,
    );
    this.recording = fake as unknown as LocalRecording;
    // like the real recorder: a track that ends (device unplugged, permission revoked) ends the recording
    for (const track of init.stream.getTracks()) track.addEventListener("ended", () => void this.stop("trackEnded"));
  }
  get kind(): TrackKind {
    return this.init.kind;
  }
  get stream(): MediaStream {
    return this.init.stream;
  }
  async stop(reason: EndReason): Promise<void> {
    if (!this.active) return;
    this.active = false;
    this.endReason = reason;
    for (const track of this.init.stream.getTracks()) track.stop();
    const meta = this.recording.meta as unknown as { state: string; endReason: EndReason | null };
    meta.state = "stopped";
    meta.endReason = reason;
    (this.recording as unknown as FakeRecording).fireChange();
    this.init.onEnded(this as never, reason);
  }
}

// ---- the collector behind fetch --------------------------------------------------

export interface ServerRequest {
  method: string;
  path: string;
  body: unknown;
}

export class FakeCollector {
  status: ParticipantStatus = "active";
  take: TakeView = { number: 0, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: null };
  ended = false;
  /** Whether this participant ever held a seat (the lobby leaver and the denied did not). */
  admitted = true;
  callEnabled = false;
  /** Whether the participant of this page is the host. */
  host = true;
  /** What the collector tells an ACTIVE participant about the room; everybody else gets an empty roster and a seat count of 0 (ADR D3). */
  roster: RosterEntry[] = [];
  seatsUsed = 1;
  settings: SessionSettings = { lobby: true, locked: false, autoTake: false, studio: null };
  /** The manifest the host reads for the uploads of the others. */
  manifest: Manifest | null = null;
  /** What `POST /rejoin` answers when the participant may come back: a new token. */
  rejoinToken = "rejoined-token";
  /** The tracks the collector holds: bytes received and whether they were finalized (with their end reason). */
  readonly tracks = new Map<string, { received: number; finalized: boolean; endReason: EndReason | null; kind: TrackKind; take?: number }>();
  readonly requests: ServerRequest[] = [];
  /** Answers every upload with an error (a collector that is out of reach), for pacing tests. */
  failUploads = false;
  /** While set, clock requests wait for it: holds a start that is waiting for its clock handshake. */
  clockGate: Promise<void> | null = null;
  /** What muting one person, or everybody, answers. */
  muteAnswer: { muted: string[]; skipped?: "not_in_call" | "mic_off" } = { muted: [] };
  /** What `POST /join` (the invite link) answers; `null` refuses the invite as expired. */
  joinAnswer: { participantId: string; participantToken: string; status: ParticipantStatus } | null = { participantId: "p9-again", participantToken: "joined-token", status: "waiting" };
  /** The microphone capture events the participant reported, in order. */
  captureEvents: CaptureEvent[] = [];
  /** The `micState` of the last status report. */
  lastMicState: string | null = null;
  /** The invite token of the last `POST /join`. */
  joinedWith: string | null = null;

  constructor(private readonly sid: string) {}

  view(): SessionView {
    return {
      sessionId: this.sid,
      ended: this.ended,
      maxParticipants: 4,
      seatsUsed: this.status === "active" ? this.seatsUsed : 0,
      you: { participantId: "p1-host", host: this.host, status: this.status, admitted: this.admitted },
      settings: this.settings,
      take: this.take,
      roster: this.status === "active" ? this.roster : [],
      callEnabled: this.callEnabled,
      renewedToken: "renewed-token",
    };
  }

  count(method: string, pathEnd: string): number {
    return this.requests.filter((request) => request.method === method && request.path.endsWith(pathEnd)).length;
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = String(input).replace(`/api/sessions/${this.sid}`, "") || "/";
    const method = init?.method ?? "GET";
    const raw = init?.body;
    const body = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw instanceof ArrayBuffer ? `<${raw.byteLength} bytes>` : null;
    this.requests.push({ method, path, body });
    const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    const removedOrWaiting = this.status !== "active";
    const refusal = this.status === "removed" ? "removed" : this.status === "left" ? "left" : "not_admitted";

    if (method === "GET" && path === "/") return json(this.view());
    if (method === "POST" && path === "/take/start") {
      this.take = { number: this.take.number + 1, state: "recording", takeId: `take-${this.take.number + 1}`, startedAtServerMs: 50_000, endedAtServerMs: null };
      return json({ take: this.take });
    }
    if (path === "/leave") {
      this.status = "left";
      return new Response(null, { status: 204 });
    }
    if (path === "/rejoin") {
      if (this.status === "removed") return json({ error: "removed" }, 403);
      if (this.status === "waiting") return json({ error: "not_admitted" }, 403);
      if (this.ended) return json({ error: "session_ended" }, 409);
      this.status = "active";
      return json({ sessionId: this.sid, participantId: "p1-host", participantToken: this.rejoinToken, status: "active" });
    }
    if (method === "POST" && path === "/join") {
      this.joinedWith = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? null;
      return this.joinAnswer ? json({ sessionId: this.sid, ...this.joinAnswer }, 201) : json({ error: "invalid_token" }, 401);
    }
    if (method === "POST" && /^\/participants\/[^/]+\/mute$|^\/participants\/mute-all$/.test(path)) return json(this.muteAnswer);
    if (method === "GET" && path === "/manifest") return this.manifest ? json(this.manifest) : json({ error: "not_found" }, 404);
    if (path === "/clock") {
      await this.clockGate;
      if (removedOrWaiting) return json({ error: refusal }, 403);
      const now = Date.now();
      return json({ serverRecvMs: now, serverSendMs: now });
    }
    if (method === "POST" && path === "/capture-events") {
      if (removedOrWaiting) return json({ error: refusal }, 403);
      this.captureEvents.push(...(body as { events: CaptureEvent[] }).events);
      return new Response(null, { status: 204 });
    }
    if (path === "/status" || path === "/call-token") {
      if (removedOrWaiting) return json({ error: refusal }, 403);
      if (path === "/status") this.lastMicState = (body as { micState?: string } | null)?.micState ?? null;
      return path === "/status" ? new Response(null, { status: 204 }) : json({ url: "wss://rtc.test", token: "t", expiresAtMs: Date.now() + 1e5, room: `sr-${this.sid}`, identity: "p1-host", host: true });
    }
    const trackMatch = /^\/tracks(?:\/([^/?]+))?(\/data|\/finalize)?/.exec(path);
    if (trackMatch) {
      const trackId = (body as { trackId?: string } | null)?.trackId ?? trackMatch[1] ?? "";
      if (path === "/tracks" && method === "POST") {
        if (this.status === "removed") return json({ error: "removed" }, 403);
        if (this.status === "waiting") return json({ error: "not_admitted" }, 403);
        this.tracks.set(trackId, { received: 0, finalized: false, endReason: null, kind: (body as { kind: TrackKind }).kind, take: (body as { take?: number }).take });
        return json({ trackId, received: 0, finalized: false });
      }
      const track = this.tracks.get(trackId);
      if (!track) return json({ error: "no_track" }, 404);
      if (trackMatch[2] === "/data") {
        if (this.failUploads) return json({ error: "boom" }, 500);
        const size = raw instanceof ArrayBuffer ? raw.byteLength : 0;
        const offset = Number(new URL(`http://x${path}`).searchParams.get("offset"));
        if (offset !== track.received) return json({ error: "offset_gap", received: track.received }, 409);
        track.received += size;
        return json({ received: track.received });
      }
      if (trackMatch[2] === "/finalize") {
        track.finalized = true;
        track.endReason = (body as { endReason: EndReason }).endReason;
        return json({ trackId, received: track.received, finalized: true });
      }
      return json({ trackId, received: track.received, finalized: track.finalized });
    }
    // every other call of a participant who is not in the room is refused like the real collector does
    if (removedOrWaiting) return json({ error: refusal }, 403);
    return json({ error: "not_found" }, 404);
  };
}

// ---- LiveKit -------------------------------------------------------------------

type Handler = (...args: unknown[]) => void;

export class FakeLiveKit {
  readonly publications: { source: string; track: FakeTrack; muted: boolean }[] = [];
  private readonly handlers = new Map<string, Handler[]>();
  /** The local participant the room events are about. */
  readonly localParticipant = { isLocal: true };
  /** What the server does when the host mutes this participant: the published microphone becomes muted and LiveKit says so. */
  hostMuteMic(): void {
    const item = this.publications.filter((entry) => entry.source === "microphone").at(-1);
    if (!item) throw new Error("no microphone published");
    item.muted = true;
    this.fire("TrackMuted", item);
  }
  /** Fires an event of the fake LiveKit room to the call. */
  fire(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }

  module(): typeof LiveKit {
    const host: FakeLiveKit = this; // eslint-disable-line @typescript-eslint/no-this-alias -- the fake room classes below close over the harness
    const RoomEvent = new Proxy({}, { get: (_target, name) => String(name) });
    const local = {
      identity: "p1-host",
      isLocal: true,
      name: "Host",
      isSpeaking: false,
      getTrackPublication: (source: string) => {
        const found = host.publications.filter((item) => item.source === source).at(-1);
        return found ? { isMuted: found.muted, track: found.track, mute: async () => ((found.muted = true), host.fire("TrackMuted", found)), unmute: async () => ((found.muted = false), host.fire("TrackUnmuted", found)) } : undefined;
      },
      publishTrack: async (track: FakeTrack, options: { source: string }) => {
        const item = { source: options.source, track, muted: false };
        host.publications.push(item);
        return {
          get isMuted() {
            return item.muted;
          },
          mute: async () => ((item.muted = true), host.fire("TrackMuted", item)),
          unmute: async () => ((item.muted = false), host.fire("TrackUnmuted", item)),
        };
      },
      unpublishTrack: async (track: FakeTrack) => {
        const index = host.publications.findIndex((item) => item.track === track);
        if (index >= 0) host.publications.splice(index, 1);
      },
    };
    class FakeRoom {
      canPlaybackAudio = true;
      remoteParticipants = new Map();
      localParticipant = local;
      on(event: string, handler: Handler): this {
        host.handlers.set(event, [...(host.handlers.get(event) ?? []), handler]);
        return this;
      }
      async connect(): Promise<void> {}
      async disconnect(): Promise<void> {}
      async startAudio(): Promise<void> {}
    }
    return {
      Room: FakeRoom,
      RoomEvent,
      Track: { Kind: { Audio: "audio", Video: "video" }, Source: { Microphone: "microphone", Camera: "camera", ScreenShare: "screen_share" } },
      DisconnectReason: { DUPLICATE_IDENTITY: 2 },
    } as unknown as typeof LiveKit;
  }
}

// ---- events, peaks, env ---------------------------------------------------------

export class FakeEvents implements EventStreamLike {
  onmessage: ((message: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;
  close(): void {
    this.closed = true;
  }
  emit(event: ServerEvent): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

export class FakePeaks implements PeakSource {
  listener: ((peakDb: number, detail?: PeakDetail) => void) | null = null;
  stops = 0;
  /** The call's echo-cancelled capture the room handed over beside the recorded mic, or null. */
  constructor(readonly speechTrack: MediaStreamTrack | null = null) {}
  start(onPeakDb: (peakDb: number, detail?: PeakDetail) => void): () => void {
    this.listener = onPeakDb;
    return () => {
      this.listener = null;
      this.stops += 1;
    };
  }
}

export interface Harness {
  room: Room;
  collector: FakeCollector;
  events: FakeEvents;
  livekit: FakeLiveKit;
  recorders: FakeRecorder[];
  peaks: FakePeaks[];
  opened: { mic: number; processedMic: number; camera: number; screen: number };
  screens: FakeStream[];
  clock: { nowMs: number };
  mics: FakeStream[];
  processedMics: FakeStream[];
  cameraStreams: FakeStream[];
  /** What the next microphone opens do: an error rejects that open, `null` lets it through; once the list is empty every open succeeds. */
  micScript: (Error | null)[];
  /** The same for the call's processed captures (`openProcessedMic`). */
  processedMicScript: (Error | null)[];
  /** Runs after a microphone was opened and before the room gets it: something that happens while a device opens. */
  hooks: { afterMicOpen: (() => Promise<void>) | null; beforeStudioRecorder: (() => Promise<void>) | null };
  /** Ids of the microphones that are plugged in; every open of a specific id that is not listed fails with `NotFoundError`. */
  plugged: string[];
  /** The pauses the room asked for between attempts (they do not wait). */
  sleeps: number[];
  /** The browser says the set of devices changed. */
  deviceChange: () => void;
  setEnv: (patch: Partial<RoomEnv>) => void;
}

export interface HarnessOptions {
  callEnabled?: boolean;
  status?: ParticipantStatus;
  take?: TakeView;
  recordingMissing?: string[];
  callMissing?: string[];
  /** Bytes every recorder holds (what the uploader has to send). */
  recordingBytes?: number;
  cameras?: number;
  /** The browser applied echo cancellation to the recorded (raw) microphone too. */
  rawMicProcessed?: boolean;
  /** This page is a guest (default: the host). */
  guest?: boolean;
  /** Host settings the collector starts with. */
  settings?: Partial<SessionSettings>;
  /** The person came through the pre-join screen with this choice. */
  entry?: PrejoinChoice;
  /** Makes the studio pipeline; absent, the browser cannot run the studio. */
  createStudio?: StudioEngineFactory;
}

/** Stubs the browser globals the room touches. Call `unstubHarness()` in `afterEach`. */
export function stubBrowser(collector: FakeCollector): void {
  const target = new EventTarget();
  vi.stubGlobal("window", Object.assign(target, { setInterval, clearInterval, setTimeout, clearTimeout, isSecureContext: true }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, _options: unknown, callback: (lock: object) => unknown) => {
        void callback({});
        return Promise.resolve();
      },
    },
    permissions: { query: async () => ({ state: "granted" }) },
    storage: { estimate: async () => ({ quota: 1e12, usage: 0 }), persisted: async () => true },
    userAgent: "Chrome/200",
  });
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value), removeItem: (key: string) => void store.delete(key) });
  vi.stubGlobal("MediaStream", FakeStream);
  vi.stubGlobal("fetch", collector.fetch);
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const sid = "sess-123456";
  const collector = new FakeCollector(sid);
  collector.callEnabled = options.callEnabled ?? false;
  collector.status = options.status ?? "active";
  collector.host = options.guest !== true;
  collector.settings = { ...collector.settings, ...options.settings };
  if (options.take) collector.take = options.take;
  stubBrowser(collector);

  const events = new FakeEvents();
  const livekit = new FakeLiveKit();
  const recorders: FakeRecorder[] = [];
  const peaks: FakePeaks[] = [];
  const screens: FakeStream[] = [];
  const mics: FakeStream[] = [];
  const processedMics: FakeStream[] = [];
  const cameraStreams: FakeStream[] = [];
  const opened = { mic: 0, processedMic: 0, camera: 0, screen: 0 };
  const clock = { nowMs: 1_000_000 };
  const cameras = options.cameras ?? 1;
  const micScript: (Error | null)[] = [];
  const processedMicScript: (Error | null)[] = [];
  const hooks: { afterMicOpen: (() => Promise<void>) | null; beforeStudioRecorder: (() => Promise<void>) | null } = { afterMicOpen: null, beforeStudioRecorder: null };
  const plugged = ["mic1"];
  const sleeps: number[] = [];
  const deviceListeners = new Set<() => void>();

  const env: RoomEnv = {
    now: () => clock.nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    recordingMissing: () => options.recordingMissing ?? [],
    callMissing: () => options.callMissing ?? [],
    openEvents: () => events,
    listDevices: async () => ({
      mics: plugged.map((deviceId) => ({ deviceId, kind: "audioinput", label: `Mic ${deviceId}` }) as MediaDeviceInfo),
      cameras: Array.from({ length: cameras }, (_, index) => ({ deviceId: `cam${index}`, kind: "videoinput", label: "Camera" }) as MediaDeviceInfo),
      outputs: [{ deviceId: "out1", kind: "audiooutput", label: "Built-in speakers" } as MediaDeviceInfo],
    }),
    onDeviceChange: (listener) => {
      deviceListeners.add(listener);
      return () => deviceListeners.delete(listener);
    },
    openMic: async (deviceId) => {
      opened.mic += 1;
      const scripted = micScript.shift();
      if (scripted) throw scripted;
      if (deviceId !== undefined && !plugged.includes(deviceId)) throw Object.assign(new Error("no such device"), { name: "NotFoundError" });
      const stream = new FakeStream([new FakeTrack("audio", { deviceId: deviceId ?? plugged[0] ?? "mic1", echoCancellation: options.rawMicProcessed === true, noiseSuppression: false, autoGainControl: false })]);
      mics.push(stream);
      if (hooks.afterMicOpen) await hooks.afterMicOpen();
      return asStream(stream);
    },
    openProcessedMic: async () => {
      opened.processedMic += 1;
      const scripted = processedMicScript.shift();
      if (scripted) throw scripted;
      const stream = new FakeStream([new FakeTrack("audio", { deviceId: "mic1", echoCancellation: true, noiseSuppression: true, autoGainControl: true })]);
      processedMics.push(stream);
      return asStream(stream);
    },
    openCamera: async () => {
      opened.camera += 1;
      const stream = new FakeStream([new FakeTrack("video", { deviceId: "cam0" })]);
      cameraStreams.push(stream);
      return asStream(stream);
    },
    openScreen: async () => {
      opened.screen += 1;
      const stream = new FakeStream([new FakeTrack("video", { displaySurface: "monitor" } as MediaTrackSettings)]);
      screens.push(stream);
      return asStream(stream);
    },
    canShareScreen: () => true,
    streamSettings: () => ({ label: "fake" }),
    pickMime: () => "video/webm",
    ...(options.createStudio ? { createStudio: options.createStudio } : {}),
    startRecorder: async (init) => {
      if (init.kind === "studio" && hooks.beforeStudioRecorder) await hooks.beforeStudioRecorder();
      const recorder = new FakeRecorder(init, options.recordingBytes ?? 2048);
      recorders.push(recorder);
      return recorder;
    },
    listRecordings: async () => [],
    watchLevel: () => () => undefined,
    peakSource: (_stream, speechTrack) => {
      const source = new FakePeaks(speechTrack);
      peaks.push(source);
      return source;
    },
    unlockAudio: async () => undefined,
    playBeep: () => ({ atClientMs: 1, outputLatencyMs: null }),
    loadLiveKit: async () => livekit.module(),
  };

  const room = new Room(sid, { participantId: "p1-host", participantToken: "token", name: "Host", host: options.guest !== true }, env, options.entry ?? null);
  return {
    room,
    collector,
    events,
    livekit,
    recorders,
    peaks,
    opened,
    screens,
    clock,
    mics,
    processedMics,
    cameraStreams,
    micScript,
    processedMicScript,
    hooks,
    plugged,
    sleeps,
    deviceChange: () => deviceListeners.forEach((listener) => listener()),
    setEnv: (patch) => Object.assign(env, patch),
  };
}

/**
 * Lets pending promises and zero-delay timers run until `done()` holds. The first 400 turns are pure `setImmediate` (the usual case
 * finishes in one); after that the wait goes on in 1 ms steps for up to 10 s, because work that touches real I/O (the fake collector's
 * `Response` bodies) finishes later than any number of turns on a loaded CI runner.
 */
export async function until(done: () => boolean, what = "condition"): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (let turn = 0; ; turn += 1) {
    if (done()) return;
    if (turn >= 400 && Date.now() > deadline) break;
    await new Promise<void>((resolve) => (turn < 400 ? setImmediate(resolve) : setTimeout(resolve, 1)));
  }
  throw new Error(`gave up waiting for: ${what}`);
}

/** Lets everything that is already scheduled run. */
export async function settle(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

export const recordingTake = (number: number, startedAtServerMs = 50_000 + number): TakeView => ({ number, state: "recording", takeId: `take-${number}`, startedAtServerMs, endedAtServerMs: null });
export const idleTake = (number: number): TakeView => ({ number, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: 60_000 });

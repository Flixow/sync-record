import {
  CONSENT_VERSION,
  type CaptureEvent,
  type CaptureTrigger,
  type ClockSample,
  type EndReason,
  type Manifest,
  type MarkerEvent,
  type ParticipantStatus,
  type PresenceState,
  type RosterEntry,
  type ServerEvent,
  type SessionSettings,
  type SessionView,
  type StartReason,
  type StudioFallback,
  type StudioId,
  type StudioTrackInfo,
  type TakeView,
  type TrackKind,
} from "../../shared/protocol.js";
import { recordingExtension } from "../../shared/recording-format.js";
import { ApiError, SessionApi, publicApi, saveCredentials, type MembershipCode, type StoredCredentials } from "./api.js";
import { describeError } from "./api-errors.js";
import { Call, type CallSource, type CallTrackWish } from "./call.js";
import { CallCapture, isProcessed, planMic, type HeadphonesAnswer, type MicPlan } from "./call-capture.js";
import { ClockSync, clientNowMs } from "./clock.js";
import { measureBleed, type DeviceLists } from "./devices.js";
import { followGuess, guessHeadphones, type BleedVerdict, type HeadphoneGuess } from "./headphones.js";
import { LevelMonitor } from "./level-monitor.js";
import { accrueRecorded, initialRecorded, leaveWarning, NOT_RECORDING_RULE, SpeechBannerGuard, speechEligible, type LeaveWarning, type RecordedTotal } from "./not-recording.js";
import { MAX_ATTEMPTS, MicNotWanted, reacquireMic, RetryBudget, type AttemptReport, type MicLoss } from "./mic-recovery.js";
import { MicWatch, type MicAlert } from "./mic-watch.js";
import { MicReportBatch } from "./mic-report.js";
import type { LevelState } from "./level-policy.js";
import { isQuotaError, type LocalRecording } from "./opfs.js";
import type { DeviceSource, PrejoinChoice } from "./prejoin.js";
import { browserEnv, type EventStreamLike, type RecorderLike, type RoomEnv } from "./room-env.js";
import { ScreenCapture } from "./screen-capture.js";
import { screenControls, takeContinues, type ScreenControls } from "./screen-share.js";
import { muteAllNotice, muteNotice } from "./mute-notice.js";
import { liveStorageLevel, minutesAt, recordingRate, type StorageLevel } from "./storage-math.js";
import { decideCaptureMode } from "./support.js";
import { TakeController, autoTakeDue, sameTake, takeNotice, type TakeFacts, type TakeNotice } from "./take-controller.js";
import { UPLINK_SAMPLE_MS, UploadBudget, uploadMode, type UploadMode } from "./upload-policy.js";
import { uploadsFromManifest, type ParticipantUpload } from "./upload-view-model.js";
import { Uploader } from "./uploader.js";
import { t } from "../i18n/index.js";
import { cameraOffsetMs } from "./studio-anchor.js";
import { MainThreadMeter, StudioController, type StudioRecordingWish } from "./studio-controller.js";
import type { StudioFrameStats } from "./studio-messages.js";

/** `finished` means the session has ended. Between takes the room is in `setup`, with the conversation going on. */
export type Phase = "setup" | "recording" | "finished";
export type Permission = "unknown" | "granted" | "denied";
export type Headphones = HeadphonesAnswer;
/** `recorded`: this device records. `callOnly`: it only takes part in the conversation. `unsupported`: it can do neither. */
export type RoomMode = "recorded" | "callOnly" | "unsupported";

export interface Notice {
  id: number;
  kind: "info" | "warn" | "error";
  text: string;
  /** A notice with a key is the only one of that key: a newer one replaces it, and it can be withdrawn by key. */
  key?: string;
}

export interface StorageInfo {
  quota: number;
  usage: number;
  free: number;
}

/** What this participant knows about the session: the settings, the take, the seats and their own place in it. */
export interface SessionMirror {
  /** False until the first answer of the collector. */
  loaded: boolean;
  settings: SessionSettings;
  take: TakeView;
  seatsUsed: number;
  maxParticipants: number;
  you: { participantId: string; host: boolean };
  status: ParticipantStatus;
  /** This participant held a seat at some point. False in the lobby and for somebody who left it or was denied. */
  admitted: boolean;
}

/** The one step that must be done before the recording starts by itself: the microphone is allowed and open. */
export type SetupStep = "mic";

/** A warning about the recorded microphone; `ok` is never shown. */
export type MicWarning = Exclude<LevelState, "ok">;

/** Round trip recorded when the clock handshake could not run; the manifest treats it as "offset unknown". */
export const UNKNOWN_RTT_MS = 1e9;
/**
 * Recording and upload progress changes with every chunk of every recorder and every upload request: the page shows it at most this
 * often (ms) instead of running the whole `notify` (every listener and every sync) for each change (S-1160).
 */
export const PROGRESS_NOTIFY_MS = 1000;
const LOCK_PREFIX = "syncrecord:session:";
const IDLE_TAKE: TakeView = { number: 0, state: "idle", takeId: null, startedAtServerMs: null, endedAtServerMs: null };

/**
 * All logic of one participant in one session: the conversation, devices, recording, takes, crash recovery, uploads,
 * presence and the host's controls. The DOM only reads `state` and calls the methods; `subscribe` fires after every change.
 * The public contract is documented in docs/adr/0001-conversation-layer.md ("Room client contract").
 */
export class Room implements DeviceSource {
  readonly api: SessionApi;
  readonly uploader: Uploader;
  readonly clock: ClockSync;
  /** The conversation (LiveKit); null until the collector says it is configured. It never feeds the recorders. */
  call: Call | null = null;

  // observable state
  /** How this device takes part (see RoomMode). */
  mode: RoomMode;
  phase: Phase = "setup";
  /** Why the room cannot be used at all; empty unless `mode` is `unsupported`. */
  missingFeatures: string[];
  /** Why this device cannot be recorded; filled in `callOnly` mode too (the view says "this device is not recorded"). */
  recordingMissing: string[];
  session: SessionMirror = {
    loaded: false,
    settings: { lobby: true, locked: false, autoTake: false, studio: null },
    take: IDLE_TAKE,
    seatsUsed: 0,
    maxParticipants: 0,
    you: { participantId: "", host: false },
    status: "active",
    admitted: true,
  };
  fatal: "invalid" | "notFound" | null = null;
  lock: "checking" | "held" | "blocked" = "checking";
  permission: Permission = "unknown";
  devices: DeviceLists = { mics: [], cameras: [], outputs: [] };
  micId = "";
  camId = "";
  wantCamera = true;
  deviceError: string | null = null;
  level = 0;
  previewCamera: MediaStream | null = null;
  headphones: Headphones = "unset";
  /** True while the ticked box came from the device-name guess, not from the user. */
  headphonesAuto = false;
  guess: { guess: HeadphoneGuess; matched: string | null } = { guess: "unknown", matched: null };
  bleed: { verdict: BleedVerdict; riseDb: number } | null = null;
  bleedBusy = false;
  storage: StorageInfo | null = null;
  persisted: boolean | null = null;
  liveStorage: { level: StorageLevel; free: number; minutes: number } | null = null;
  starting = false;
  roster: RosterEntry[] = [];
  ended = false;
  recorders: RecorderLike[] = [];
  recordings: LocalRecording[] = [];
  recoveredCount = 0;
  private recoveredIds = new Set<string>();
  /** True while a recovered recording still waits for its upload to finish. */
  get recoveryPending(): boolean {
    return this.recordings.some((rec) => this.recoveredIds.has(rec.meta.recordingId) && !rec.meta.complete);
  }
  startedAtMs: number | null = null;
  clapUntilMs = 0;
  results: Manifest | null = null;
  notices: Notice[] = [];
  online = true;

  private readonly env: RoomEnv;
  private micStream: MediaStream | null = null;
  private camStream: MediaStream | null = null;
  private stopLevel: (() => void) | null = null;
  private events: EventStreamLike | null = null;
  private listeners = new Set<() => void>();
  private levelListeners = new Set<(level: number) => void>();
  private peakListeners = new Set<(peakDb: number) => void>();
  private readonly reportBatch = new MicReportBatch();
  private releaseLock: (() => void) | null = null;
  private storageTimer: number | null = null;
  private resultsTimer: number | null = null;
  private uploadsTimer: number | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private lastPresence = "";
  private noticeSeq = 0;
  private disposed = false;
  private checkingMembership = false;
  private offDeviceChange: (() => void) | null = null;
  private callEnabled = false;
  private activated = false;
  /** The devices are open (or being opened) for this stay in the room, with a seat or in the lobby. */
  private devicesStarted = false;
  /** Bumped whenever the preview devices are released: a device that finishes opening after that is closed again, never kept (S-1218). */
  private previewEpoch = 0;
  /** The conversation was left by hand: after a take ends the devices stay released until the person opens them or joins again. */
  private hungUp = false;
  /** The person came through the pre-join screen: the conversation is joined without another click. */
  private entered: boolean;
  /** The host's client asked for the automatic first take (once per page; the server's take number says whether one ever ran). */
  private autoTakeAsked = false;
  /** A start for a take that runs is queued because the participant just became ready. */
  private takeStartQueued = false;

  // takes
  private readonly takes = new TakeController();
  /** The take number the running recorders belong to; null while none run or they were started while no take ran. */
  private runTake: number | null = null;
  /** Take decisions and starts run one after the other, so a stop can never overtake a start that is still opening devices. */
  private queue: Promise<void> = Promise.resolve();
  private reopening: Promise<void> | null = null;

  // screen, call capture, levels, uploads
  private readonly screen: ScreenCapture;
  private readonly callCapture: CallCapture;
  private readonly levelMonitor: LevelMonitor;
  /** "You are speaking and nothing is recorded": counts the host's speech while no take runs (ADR 0001, D5). */
  private readonly speechBanner: SpeechBannerGuard;
  /** How much of the session was recorded, as far as this page knows (the leave warning). */
  private recordedTotal: RecordedTotal = { ms: 0, known: false };
  /** When the host first had everything ready in this page's stay; null before. A host who never was ready is not warned when he leaves. */
  private firstReadyAtMs: number | null = null;
  private monitored: MediaStream | null = null;
  /** The call's echo-cancelled capture the level monitor reads beside the recorded mic, or null. */
  private monitoredSpeech: MediaStreamTrack | null = null;
  private levelState: LevelState = "ok";
  private dismissedWarning: LevelState | null = null;
  /** The recorded microphone turned out processed while the call capture was open: the call sends the raw clone from then on. */
  private processedLatch = false;
  /**
   * The call's processed capture failed to open in this stretch of the call: the call sends the raw clone instead of opening it again
   * on every change. Unlike the latch, a new device or a new call tries again.
   */
  private captureGaveUp = false;
  /** The "use headphones" warning was given for the current stretch in which the call sends the raw microphone without headphones. */
  private headphonesWarned = false;
  private lastUploadMode: UploadMode = "full";
  /** The shared trickle budget of every recording of this participant, fed by `sampleUplink` while trickling. */
  private readonly uploadBudget = new UploadBudget();
  private uplinkTimer: number | null = null;
  private uplinkSampling = false;
  /** A `notify` asked for by recording or upload progress, run once `PROGRESS_NOTIFY_MS` after the first such change (see `notifyProgress`). */
  private progressTimer: number | null = null;
  private readonly studio: StudioController;
  private readonly mainMeter: MainThreadMeter | null;
  /** The studio recording that runs, if any: a recorder of its own, kept out of `recorders` so that nothing counts it as the take (ADR 0001, D17). */
  private studioRecorder: RecorderLike | null = null;

  // microphone recovery (S-0866): a recorded microphone that ends during a take is opened again and recorded as a new segment
  /** The microphone is not being recorded during a take and the client is bringing it back (`retrying`) or has given up (`failed`); null otherwise. */
  micLoss: MicLoss | null = null;
  private readonly micBudget = new RetryBudget();
  private recovering: Promise<void> | null = null;
  private readonly micWatch = new MicWatch();
  private micWatchTimer: number | null = null;
  private captureLog: CaptureEvent[] = [];
  private captureSent = 0;
  private captureFlushing = false;
  private captureSeq = 0;
  private micIdsAtGiveUp = "";
  private autoStartKey = "";

  /**
   * `entry` is what the person chose on the pre-join screen: the room starts from the same devices and headphones answer, and
   * joins the conversation by itself as soon as it has a seat (right away, or when the host lets them in).
   */
  constructor(
    readonly sid: string,
    readonly creds: StoredCredentials,
    env: RoomEnv = browserEnv(),
    entry: PrejoinChoice | null = null,
  ) {
    this.env = env;
    this.entered = entry !== null;
    if (entry) {
      this.micId = entry.micId;
      this.camId = entry.camId;
      this.wantCamera = entry.wantCamera;
      this.headphones = entry.headphones;
    }
    const missingForRecording = env.recordingMissing();
    const missingForCall = env.callMissing();
    this.mode = decideCaptureMode(missingForRecording, missingForCall) ?? "unsupported";
    this.recordingMissing = missingForRecording;
    this.missingFeatures = this.mode === "unsupported" ? [...new Set([...missingForRecording, ...missingForCall])] : [];
    this.session.you = { participantId: creds.participantId, host: creds.host };
    this.api = new SessionApi(sid, creds.participantToken, (code) => this.onMembership(code));
    this.uploader = new Uploader(this.api, { mode: () => this.uploadMode, budget: () => this.uploadBudget.bytesPerSecond });
    this.clock = new ClockSync(() => this.api.clock());
    // Samples taken while recording go into every active recording, so a crash keeps them.
    this.clock.onSample = (sample) => {
      for (const recorder of this.recorders.filter((r) => r.active)) {
        recorder.recording.meta.clockSamples.push(sample);
        void recorder.recording.saveMeta();
      }
    };
    this.screen = new ScreenCapture({
      open: () => env.openScreen(),
      onChange: () => this.notify(),
      onEndedByBrowser: () => void this.stopScreenRecorders(),
    });
    this.callCapture = new CallCapture({ open: (deviceId) => env.openProcessedMic(deviceId), onChange: () => this.notify() });
    this.mainMeter = env.createStudio && typeof PerformanceObserver !== "undefined" ? new MainThreadMeter(env.now) : null;
    this.studio = new StudioController({ factory: env.createStudio, now: env.now, mainBusy: () => this.mainMeter?.read() ?? 0, onChange: () => this.notify() });
    this.speechBanner = new SpeechBannerGuard(env.notRecordingRule ?? NOT_RECORDING_RULE);
    this.levelMonitor = new LevelMonitor({
      now: env.now,
      micActive: () => !(this.call?.connected && this.call.micMuted),
      onState: (state) => {
        this.levelState = state;
        this.dismissedWarning = null;
        this.notify();
      },
      onPeak: (peakDb, state) => this.onMicPeak(peakDb, state),
    });
    this.uploader.subscribe(() => this.notifyProgress());
    window.addEventListener("beforeunload", this.onBeforeUnload);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("pageshow", this.onPageShow);
    document.addEventListener("visibilitychange", this.onVisibility);
    document.addEventListener("keydown", this.onKeyDown);
  }

  // ---- plumbing ----------------------------------------------------------

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The microphone level changes ~12 times a second, so it has its own cheap channel. */
  onLevel(listener: (level: number) => void): () => void {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  }

  /** Peak of the microphone that is sent into the conversation, dBFS, about ten times a second (the host's own tile meter). */
  onPeak(listener: (peakDb: number) => void): () => void {
    this.peakListeners.add(listener);
    return () => this.peakListeners.delete(listener);
  }

  /**
   * One reading of the recorded microphone. A guest sends the host a report of it once a second (AU4); the host's own reading is only
   * drawn. The report is a copy of numbers the level monitor already has: nothing here reads or changes a recorder.
   */
  private onMicPeak(peakDb: number, state: LevelState): void {
    this.peakListeners.forEach((listener) => listener(peakDb));
    if (this.speechBanner.push(this.env.now(), peakDb, this.speechEligibleNow())) this.notify();
    const call = this.call;
    if (this.isHost || !call?.connected) return;
    const report = this.reportBatch.push(this.env.now(), peakDb, state, !call.micMuted);
    if (!report) return;
    const hosts = this.roster.filter((entry) => entry.host && entry.status === "active" && entry.participantId !== this.creds.participantId).map((entry) => entry.participantId);
    call.sendMicReport(report, hosts);
  }

  notify(): void {
    if (this.disposed) return;
    if (this.progressTimer !== null) {
      window.clearTimeout(this.progressTimer); // this run shows the progress too
      this.progressTimer = null;
    }
    if (this.firstReadyAtMs === null && this.isHost && this.mode === "recorded" && this.isActive && this.missingToStartKeys.length === 0) this.firstReadyAtMs = this.env.now();
    this.call?.setHostView(this.isHost);
    for (const listener of this.listeners) listener();
    this.syncPresence();
    this.syncCallCapture();
    this.syncLevelMonitor();
    this.syncUploadMode();
    this.syncTakeStart();
    this.syncAutoTake();
    this.syncMicWatchTimer();
    this.syncStudio();
    void this.call?.sync(); // the recording path may have a new track (device change, take started, screen share on or off)
  }

  /** Progress of a recording or an upload: one `notify` within `PROGRESS_NOTIFY_MS` covers every change until then. */
  private notifyProgress(): void {
    if (this.progressTimer !== null || this.disposed) return;
    this.progressTimer = window.setTimeout(() => {
      this.progressTimer = null;
      this.notify();
    }, PROGRESS_NOTIFY_MS);
  }

  get isHost(): boolean {
    return this.creds.host;
  }

  /** Whether this collector runs the conversation (LiveKit). False: everybody is recorded but nobody sees or hears the others. */
  get callAvailable(): boolean {
    return this.callEnabled;
  }

  /** True while this participant sits in the session (holds a seat). `waiting`, `left` and `removed` ones do not. */
  get isActive(): boolean {
    return this.session.status === "active";
  }

  get kinds(): TrackKind[] {
    const kinds: TrackKind[] = ["audio"];
    if (this.wantCamera && this.devices.cameras.length > 0) kinds.push("camera");
    if (this.screen.sharing) kinds.push("screen");
    if (this.studioChoice !== null && this.mode === "recorded" && kinds.includes("camera") && !["recording-off", "call-off"].includes(this.studio.level)) kinds.push("studio");
    return kinds;
  }

  /** Recordings of this participant on this device that are not fully uploaded yet. */
  get unfinishedRecordings(): LocalRecording[] {
    return this.recordings.filter((rec) => !rec.meta.complete);
  }

  get recordingKinds(): TrackKind[] {
    return this.recorders.filter((recorder) => recorder.active).map((recorder) => recorder.kind);
  }

  /** What is still missing before this participant records by themselves: only the microphone. */
  get missingToStartKeys(): SetupStep[] {
    if (this.mode !== "recorded") return [];
    return this.permission !== "granted" || !this.micStream ? ["mic"] : [];
  }

  /** The same, as words for the person. A device that is not recorded is never ready: its only "missing" is that notice. */
  get missingToStart(): string[] {
    if (this.mode !== "recorded") return [t("room.callOnly.notice")];
    return this.missingToStartKeys.map((step) => t(`start.need.${step}`));
  }

  /** The browser can share a screen (phones cannot): without it the page has no "Share screen". */
  get canShareScreen(): boolean {
    return this.env.canShareScreen();
  }

  private notice(kind: Notice["kind"], text: string, key?: string): void {
    this.notices = [...this.notices.filter((item) => item.text !== text && (key === undefined || item.key !== key)), { id: (this.noticeSeq += 1), kind, text, ...(key === undefined ? {} : { key }) }];
    this.notify();
  }

  private withdrawNotice(key: string): void {
    if (!this.notices.some((item) => item.key === key)) return;
    this.notices = this.notices.filter((item) => item.key !== key);
    this.notify();
  }

  dismissNotice(id: number): void {
    this.notices = this.notices.filter((item) => item.id !== id);
    this.notify();
  }

  private readonly onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (this.recordingKinds.length > 0 || this.uploader.busy() || this.leaveWarning !== null) event.preventDefault();
  };

  /**
   * The page is going away (tab or window closed, navigation): every device is let go, as far as the page can do it in this event. The call's
   * clones and the previews stop at once; a recorder finishes (the last chunk is written, then its tracks stop), and what a tab that dies
   * before that leaves on disk is closed by the recovery of the next visit.
   */
  private readonly onPageHide = (): void => {
    void this.call?.leave();
    this.callCapture.drop();
    this.screen.stop();
    for (const recorder of this.recorders) void recorder.stop("stopped");
    void this.stopStudioRecorder("stopped");
    this.releasePreview();
  };

  /** A page restored from the back/forward cache has released everything on `pagehide`: it starts afresh instead of showing a room that holds nothing. */
  private readonly onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) window.location.reload();
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState === "visible" && this.recordingKinds.length > 0) void this.acquireWakeLock();
  };

  private async acquireWakeLock(): Promise<void> {
    try {
      this.wakeLock = (await navigator.wakeLock?.request("screen")) ?? null;
    } catch {
      this.wakeLock = null; // best effort only
    }
  }

  private syncPresence(): void {
    if (this.fatal || this.lock !== "held" || this.mode === "unsupported" || !this.isActive) return;
    void this.flushCaptureLog(); // what happened before the seat (in the lobby) goes now
    if (this.mode === "callOnly") {
      // This device never records: the host's roster says "call only" instead of showing an idle participant.
      const studioFallback = this.studio.fallback;
      const callOnlyKey = `callOnly:${studioFallback ? `${studioFallback.level}/${studioFallback.reason}` : ""}`;
      if (this.lastPresence === callOnlyKey) return;
      this.lastPresence = callOnlyKey;
      void this.api.status({ state: "idle", kinds: [], callOnly: true, ...(studioFallback ? { studioFallback } : {}) }).catch(() => {
        this.lastPresence = ""; // retried on the next change
      });
      return;
    }
    let state: PresenceState = "idle";
    if (this.recordingKinds.length > 0) state = "recording";
    else if (this.phase === "finished") state = "stopped";
    else if (this.missingToStart.length === 0) state = "ready";
    const kinds = state === "recording" ? this.recordingKinds : [];
    const micState = this.micLoss?.state;
    const studioFallback = this.studio.fallback;
    const key = `${state}:${kinds.join(",")}:${micState ?? ""}:${studioFallback ? `${studioFallback.level}/${studioFallback.reason}` : ""}`;
    if (key === this.lastPresence) return;
    this.lastPresence = key;
    void this.api
      .status({
        state,
        kinds,
        ...(micState ? { micState } : {}),
        ...(studioFallback ? { studioFallback } : {}),
        ...(state === "recording" ? { consentVersion: CONSENT_VERSION } : {}),
      })
      .catch(() => {
        this.lastPresence = ""; // retried on the next change
      });
  }

  // ---- startup -----------------------------------------------------------

  async init(): Promise<void> {
    if (this.mode === "unsupported") return this.notify();
    if (this.mode === "recorded") {
      await this.acquireLock();
      if (this.lock !== "held") return this.notify();
    } else {
      this.lock = "held"; // nothing is recorded here, so there is nothing to protect with a lock
    }
    await this.afterLock();
  }

  /** "Try again" after the user closed the other tab. The lock is never taken from a tab that may still be recording. */
  async retryLock(): Promise<void> {
    await this.acquireLock();
    if (this.lock === "held") await this.afterLock();
    this.notify();
  }

  private async acquireLock(): Promise<void> {
    // A tab that just crashed may still hold the lock for a moment: retry before giving up.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const acquired = await new Promise<boolean>((resolve) => {
        void navigator.locks.request(LOCK_PREFIX + this.sid, { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false);
            return undefined;
          }
          resolve(true);
          return new Promise<void>((release) => {
            this.releaseLock = release;
          });
        });
      });
      if (acquired) {
        this.lock = "held";
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    this.lock = "blocked";
  }

  private async afterLock(): Promise<void> {
    if (!(await this.loadSession())) return;
    saveCredentials(this.sid, { ...this.creds, participantToken: this.api.token });
    if (this.mode === "unsupported") return this.notify();
    this.connectEvents();
    if (this.session.status === "active") await this.initActive();
    else if (this.session.status === "waiting") await this.initDevices(); // the lobby is the time to check the camera and microphone
    else if (this.session.status === "removed" || this.session.status === "left") await this.recoverRecordings(); // what was recorded still uploads
    this.notify();
    // Through the pre-join screen with a seat at once (no lobby): the one click was "Join", so the conversation starts now.
    if (this.entered && this.session.status === "active") void this.joinConversation();
  }

  /** Reads the session. False when the room cannot go on (the token is not accepted, or the session is gone). */
  private async loadSession(): Promise<boolean> {
    try {
      this.applyView(await this.api.view());
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) this.fatal = "invalid";
      else if (error instanceof ApiError && error.status === 404) this.fatal = "notFound";
      else this.notice("error", t("err.server"));
      if (this.fatal) {
        // Local copies stay reachable (delete; download while the whole recording is still here) even when the token is no longer accepted.
        this.recordings = this.mode === "recorded" ? (await this.env.listRecordings(this.sid).catch(() => [])).filter((rec) => rec.meta.participantId === this.creds.participantId) : [];
        this.notify();
        return false;
      }
    }
    return true;
  }

  private applyView(view: SessionView): void {
    if (view.renewedToken) this.api.token = view.renewedToken; // sliding expiry: every visit renews the token
    if (view.renewedInviteToken) this.creds.inviteToken = view.renewedInviteToken; // the invite link of a host that comes back must not have expired
    this.roster = view.roster;
    this.ended = view.ended;
    this.callEnabled = view.callEnabled;
    if (!this.session.loaded) this.recordedTotal = initialRecorded(view.take);
    this.session = {
      loaded: true,
      settings: view.settings,
      take: view.take,
      seatsUsed: view.seatsUsed,
      maxParticipants: view.maxParticipants,
      you: { participantId: view.you.participantId, host: view.you.host },
      status: view.you.status,
      admitted: view.you.admitted,
    };
    if (this.mode === "callOnly" && !view.callEnabled) {
      // A device that cannot record is only useful with a conversation: without one it is as unsupported as before.
      this.mode = "unsupported";
      this.missingFeatures = [...this.recordingMissing];
    }
  }

  /** Everything that needs a seat: clock, local recordings, devices, the conversation, the running take. Runs once. */
  private async initActive(): Promise<void> {
    if (this.activated) return;
    this.activated = true;
    if (this.callEnabled) this.enableCall();
    void this.clock.handshake().then(() => this.notify()).catch(() => this.notice("error", t("err.server")));
    if (this.mode === "recorded") {
      await this.recoverRecordings();
      await this.refreshStorage();
      // What the collector holds whole leaves the browser storage, in every other session on this device (this one's uploader frees its
      // own); the panel then shows the room it made.
      void this.env.releaseUploaded?.(this.sid).then((freed) => (freed > 0 ? this.refreshStorage() : undefined)).catch(() => undefined);
    }
    await this.initDevices();
    if (this.ended) this.phase = "finished";
    this.notify();
    if (this.ended && this.isHost) void this.pollResults();
    this.applyTake(this.session.take, true);
  }

  /**
   * Lists the devices and, when the browser already allows the microphone, opens the previews. Needs no seat: somebody in the lobby
   * checks their camera and microphone while they wait. Runs once per stay; leaving the room releases the devices and re-arms it.
   */
  private async initDevices(): Promise<void> {
    if (this.devicesStarted) return;
    this.devicesStarted = true;
    this.offDeviceChange = this.env.onDeviceChange(
      () =>
        void this.refreshDevices().then(() => {
          this.logCapture({ event: "deviceChange", microphones: this.devices.mics.length });
          this.retryOnDeviceChange();
        }),
    );
    await this.refreshDevices();
    // Somebody who just allowed the devices on the pre-join screen is not asked to do it again: the browser either remembers the answer
    // (and says nothing) or asks once more. Anybody else gets the devices only when the browser already allows them.
    if (this.entered) return this.requestPermissions();
    try {
      const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
      if (status.state === "granted") await this.requestPermissions();
    } catch {
      // permission query is optional
    }
  }

  private enableCall(): void {
    if (this.call) return;
    const call = new Call({
      token: () => this.api.callToken(),
      track: (source) => this.wishForCall(source),
      joinMuted: () => this.micPlan().joinMuted,
      ...(this.env.loadLiveKit ? { loadLiveKit: this.env.loadLiveKit } : {}),
    });
    // The call card redraws on call changes only; a call change must not run the recording-side sync again.
    call.subscribe(() => {
      if (this.disposed) return;
      for (const listener of this.listeners) listener();
      this.syncCallCapture();
      this.syncLevelMonitor();
      this.syncUploadMode();
    });
    this.call = call;
  }

  // ---- what the call sends -------------------------------------------------

  /** The live track of a preview or a running recorder for a kind of recording, or null. */
  private liveTrack(kind: "audio" | "camera"): MediaStreamTrack | null {
    const recorder = this.recorders.filter((item) => item.active && item.kind === kind).at(-1);
    const stream = recorder?.stream ?? (kind === "audio" ? this.micStream : this.camStream);
    const track = (kind === "audio" ? stream?.getAudioTracks()[0] : stream?.getVideoTracks()[0]) ?? null;
    return track?.readyState === "live" ? track : null;
  }

  /** The mic route of the call (ADR D9): a clone of the raw recorded track, or a separate processed capture. */
  private micPlan(): MicPlan {
    const recordedTrack = this.liveTrack("audio");
    const bothOpen = this.callCapture.track !== null && recordedTrack !== null;
    const failed = this.callCapture.failed !== null;
    return planMic({
      mode: this.mode === "callOnly" ? "callOnly" : "recorded",
      headphones: this.headphones,
      // A separate capture that cannot be opened is treated like a shared one: no safe way to send the mic unmuted without headphones.
      recordedProcessed: this.processedLatch || this.captureGaveUp || failed ? true : bothOpen && recordedTrack ? isProcessed(recordedTrack.getSettings()) : null,
    });
  }

  /**
   * What the call should send for a source, as a stable key plus the track to clone. The call publishes clones only, so the
   * recorders keep exactly what they had; `undefined` means "keep what is sent" (between takes the devices are re-opened).
   */
  private wishForCall(source: CallSource): CallTrackWish | null | undefined {
    if (source === "screen") {
      const track = this.screen.track;
      const key = this.screen.key;
      return track && key ? { key, track } : null;
    }
    if (source === "camera") {
      if (!this.wantCamera) return null;
      const track = this.liveTrack("camera");
      if (!track) return undefined;
      // The studio picture while the studio works for the call; otherwise the raw camera, as always.
      return this.studio.callWish() ?? { key: `camera:${this.camId}`, track };
    }
    const plan = this.micPlan();
    if (plan.route === "processed" && this.mode === "recorded") {
      const track = this.callCapture.track;
      const key = this.callCapture.key;
      return track && key ? { key, track } : undefined;
    }
    const track = this.liveTrack("audio");
    return track ? { key: `mic:${this.micId}:${this.mode === "callOnly" ? "own" : "raw"}`, track } : undefined;
  }

  /** Keeps the separate processed capture open exactly while the call needs it (recorded device, call running; headphones or not). */
  private syncCallCapture(): void {
    const inCall = this.mode === "recorded" && this.call !== null && this.call.state !== "off" && this.isActive && !this.ended;
    if (!inCall) {
      this.callCapture.drop();
      this.headphonesWarned = false;
      this.captureGaveUp = false;
      return;
    }
    const recordedTrack = this.liveTrack("audio");
    if (!this.processedLatch && this.callCapture.track && recordedTrack && isProcessed(recordedTrack.getSettings())) {
      // Both captures exist and the recorded one is processed: the browser shared the processing. Drop the extra capture and send
      // the raw clone (with headphones it is safe to send; without, see below).
      this.processedLatch = true;
    }
    // A capture that cannot be opened is given up until another device is chosen or the call starts again: dropping it clears the
    // failure, and opening it again on every change would fail, warn and mute again each time.
    if (this.callCapture.failed !== null) this.captureGaveUp = true;
    // The call sends the raw microphone without headphones: it stays muted and the person is told why. Checked on every change, not only
    // when the latch trips: headphones unticked later (by hand or by the device-name guess) must mute it too.
    const needsHeadphones = this.micPlan().notice === "useHeadphones";
    const warn = needsHeadphones && !this.headphonesWarned;
    this.headphonesWarned = needsHeadphones; // before the notice: it notifies, and the listeners run this again
    if (warn) {
      this.notice("warn", t("call.useHeadphones"));
      if (this.call?.connected && !this.call.micMuted) void this.call.toggleMic();
    }
    if (this.micPlan().route === "processed") this.callCapture.want(this.micId || undefined);
    else this.callCapture.drop();
  }

  // ---- microphone warning ----------------------------------------------------

  /** The recorded microphone is silent, too quiet or clipping (and the participant has not dismissed that warning). */
  get micWarning(): MicWarning | null {
    return this.levelState === "ok" || this.levelState === this.dismissedWarning ? null : this.levelState;
  }

  /** The state of the recorded microphone, whether or not the participant dismissed its warning. */
  get micLevelState(): LevelState {
    return this.levelState;
  }

  dismissMicWarning(): void {
    this.dismissedWarning = this.levelState;
    this.notify();
  }

  /**
   * Watches the recorded microphone while the conversation or a take runs; the recording itself is never touched. While the call has
   * its own echo-cancelled capture of the same microphone (with or without headphones since S-1218), the monitor reads that too, to
   * tell the person's own speech from the others' voices that the speakers play into the raw microphone (ADR 0001, D9).
   */
  private syncLevelMonitor(): void {
    // A ready host is watched without a conversation and without a take too: the banner "you are speaking and nothing is recorded" reads these levels.
    const watching = this.mode === "recorded" && this.isActive && !this.ended && (this.call?.connected === true || this.recordingKinds.length > 0 || (this.isHost && this.missingToStartKeys.length === 0));
    const track = watching ? this.liveTrack("audio") : null;
    const stream = track ? (this.recorders.filter((item) => item.active && item.kind === "audio").at(-1)?.stream ?? this.micStream) : null;
    const callTrack = this.callCapture.track;
    const speech = stream && callTrack?.readyState === "live" ? callTrack : null;
    if (stream === this.monitored && speech === this.monitoredSpeech) return;
    this.monitored = stream;
    this.monitoredSpeech = speech;
    // Between two takes the devices are re-opened: the policy keeps its state over that short gap (a long gap resets it).
    this.levelMonitor.attach(stream ? this.env.peakSource(stream, speech) : null);
    if (!watching) {
      this.levelState = "ok";
      this.dismissedWarning = null;
    }
  }

  // ---- upload against the call -----------------------------------------------

  /**
   * Full speed, trickle while a take and the call share the uplink, or paused while the call connection is poor (ADR D10). A browser
   * storage that refuses writes or is critical gets full speed: only the upload frees room, and the recording comes before the call.
   */
  get uploadMode(): UploadMode {
    return uploadMode({
      takeRunning: this.session.take.state === "recording" && !this.ended,
      callConnected: this.call?.connected === true,
      quality: this.call?.quality ?? "unknown",
      saveData: (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true,
      storageTight: this.liveStorage?.level === "critical" || this.storageHold !== null,
    });
  }

  private syncUploadMode(): void {
    const mode = this.uploadMode;
    this.syncUplinkSampling(mode === "trickle");
    if (mode === this.lastUploadMode) return;
    this.lastUploadMode = mode;
    this.uploader.refreshPolicy();
  }

  /** While trickling, the uplink is read every `UPLINK_SAMPLE_MS` and the shared upload budget follows it (upload-policy `UploadBudget`). */
  private syncUplinkSampling(wanted: boolean): void {
    if (wanted && this.uplinkTimer === null) {
      this.uplinkTimer = window.setInterval(() => void this.sampleUplink(), UPLINK_SAMPLE_MS);
    } else if (!wanted && this.uplinkTimer !== null) {
      window.clearInterval(this.uplinkTimer);
      this.uplinkTimer = null;
    }
  }

  private async sampleUplink(): Promise<void> {
    if (this.uplinkSampling || !this.call) return;
    this.uplinkSampling = true;
    try {
      const sample = await this.call.uplinkSample();
      if (sample && !this.disposed && this.uploadBudget.update(sample)) this.uploader.refreshPolicy();
    } finally {
      this.uplinkSampling = false;
    }
  }

  // ---- events ------------------------------------------------------------

  private connectEvents(): void {
    const source = this.env.openEvents(this.api.eventsUrl());
    this.events = source;
    source.onmessage = (message) => this.onEvent(JSON.parse(message.data as string) as ServerEvent);
    source.onerror = () => {
      this.online = false;
      this.notify();
    };
    source.onopen = () => {
      this.online = true;
      this.notify();
    };
  }

  private onEvent(event: ServerEvent): void {
    if (event.type === "roster") {
      this.roster = event.roster;
      // Only an active participant is told who is in the room: for everybody else the list is empty and says nothing about the seats.
      if (this.isActive) this.session.seatsUsed = event.roster.filter((entry) => entry.status === "active").length;
    } else if (event.type === "marker") {
      this.onMarker(event.marker);
    } else if (event.type === "settings") {
      this.session.settings = event.settings;
    } else if (event.type === "take") {
      this.applyTake(event.take);
    } else if (event.type === "you") {
      void this.applyStatus(event.status);
    } else if (event.type === "ended") {
      this.ended = true;
      this.screen.stop();
      void this.call?.leave();
      void this.stopMine("sessionEnded").then(() => {
        if (this.isHost) void this.pollResults();
      });
    }
    this.notify();
  }

  // ---- participant status: lobby, removal, leaving ----------------------------

  private async applyStatus(status: ParticipantStatus): Promise<void> {
    const before = this.session.status;
    if (before === status) return;
    const taking = status === "active" && (before === "waiting" || before === "left");
    // The take this page knows is from before the seat: it is read again below, and nothing may start from the old one meanwhile.
    if (taking) this.activated = false;
    this.session.status = status;
    this.notify();
    if (taking) {
      // Admitted (or back after leaving): only now the participant gets a seat, a clock and the call. The devices of somebody who
      // waited in the lobby are open already; those of somebody who left were released.
      if (before === "left") this.rearmDevices();
      this.lastPresence = ""; // the collector forgot the presence when the participant left
      await this.loadSession();
      await this.initActive();
      // The lobby promised "you join automatically": somebody who was let in does not have to press "Join the conversation" as well.
      // Coming back after leaving is a choice of their own, so that stays a click.
      if (before === "waiting") void this.joinConversation();
    } else if (status === "removed" || status === "left") {
      await this.leaveForGood(status);
    }
    this.notify();
  }

  /**
   * A call was refused with a code that says where this participant stands (`not_admitted`, `removed`, `left`): the page follows,
   * with the lobby, the removed or the left screen. The refusal may be stale (the host let the person in a moment ago), so the
   * view, which every status may read, has the last word; the code is used only when the view cannot be read.
   */
  private onMembership(code: MembershipCode): void {
    if (this.disposed || this.checkingMembership) return;
    this.checkingMembership = true;
    const fromCode: ParticipantStatus = code === "not_admitted" ? "waiting" : code;
    void this.api
      .view()
      .then((view) => view.you.status)
      .catch(() => fromCode)
      .then((status) => this.applyStatus(status))
      .finally(() => {
        this.checkingMembership = false;
      });
  }

  /**
   * The participant is not in the session any more. Their recorders stop (`removed`: the host's decision; `left`: their own),
   * the conversation and the screen end, and the devices are released. What was recorded KEEPS uploading: the data was recorded
   * under the link notice and the collector still accepts the data and the end of tracks it already knows.
   */
  private async leaveForGood(status: "removed" | "left"): Promise<void> {
    // A removal is final: the collector has closed the stream and would refuse a new one, so do not report "offline" for it.
    if (status === "removed") this.events?.close();
    await this.stopRecorders(status === "removed" ? "removed" : "stopped");
    this.screen.stop();
    await this.call?.leave();
    this.callCapture.drop();
    this.levelMonitor.stop();
    this.monitored = null;
    this.monitoredSpeech = null;
    this.releasePreview();
    this.rearmDevices();
    this.clock.stopPeriodic();
  }

  /** The devices were released: the next stay in the room lists and opens them again. */
  private rearmDevices(): void {
    this.offDeviceChange?.();
    this.offDeviceChange = null;
    this.devicesStarted = false;
  }

  // ---- takes -------------------------------------------------------------

  private takeFacts(): TakeFacts {
    return {
      mode: this.mode === "recorded" ? "recorded" : "callOnly",
      status: this.session.status,
      ended: this.ended,
      ready: this.missingToStart.length === 0,
      recording: this.starting || this.recordingKinds.length > 0,
      runOpen: this.phase === "recording",
      runTake: this.runTake,
    };
  }

  /** While a take runs and this participant is not recording: since when, and what is missing. Null otherwise. */
  get takeNotice(): TakeNotice | null {
    const { mode, status, ended, ready, recording } = this.takeFacts();
    return takeNotice(this.session.take, { mode, status, ended, ready, recording }, this.missingToStart);
  }

  private speechEligibleNow(): boolean {
    return speechEligible({
      viewerIsHost: this.isHost,
      recordedDevice: this.mode === "recorded",
      active: this.isActive,
      ended: this.ended,
      running: this.session.take.state === "recording",
      ready: this.missingToStartKeys.length === 0,
    });
  }

  /** The host has spoken for about a minute with no take running and has not closed the banner: it says nothing is being recorded. */
  get speechWarning(): boolean {
    return this.speechBanner.shown && this.speechEligibleNow();
  }

  dismissSpeechWarning(): void {
    this.speechBanner.dismiss(this.env.now());
    this.notify();
  }

  /** What the host is told before he ends or leaves the session or closes the tab: nothing, or only a few seconds, was recorded. Null: no warning. */
  get leaveWarning(): LeaveWarning | null {
    const take = this.session.take;
    const runningMs = take.state === "recording" && take.startedAtServerMs !== null ? Math.max(0, this.serverNowMs() - take.startedAtServerMs) : 0;
    return leaveWarning(
      {
        viewerIsHost: this.isHost,
        recordedDevice: this.mode === "recorded",
        active: this.isActive,
        ended: this.ended,
        recorded: this.recordedTotal,
        runningMs,
        readyMs: this.firstReadyAtMs === null ? 0 : this.env.now() - this.firstReadyAtMs,
      },
      this.env.notRecordingRule,
    );
  }

  /** The collector's clock now, from the best clock sample (the take's start time is a server time). */
  serverNowMs(): number {
    return clientNowMs() + (this.clock.hasSamples() ? this.clock.best().offsetMs : 0);
  }

  /** A take event (or the take of the view). A duplicate of the take already known does nothing unless `force`. */
  private applyTake(take: TakeView, force = false): void {
    const changed = !sameTake(this.session.take, take);
    if (changed) this.recordedTotal = accrueRecorded(this.recordedTotal, this.session.take, take);
    if (take.state === "recording") this.speechBanner.reset();
    this.session.take = take;
    if (take.state !== "recording") this.clearMicLoss();
    this.syncUploadMode();
    if (!changed && !force) return;
    if (this.isHost && this.session.loaded) void this.pollUploads();
    this.enqueue(() => this.followTake());
    this.notify();
  }

  /** What the controller says to do for the take as it is now: adopt, stop or start recorders. Runs in the queue. */
  private async followTake(): Promise<void> {
    await this.reopening;
    // A recorded participant who hung up the conversation before this take has no devices open (S-1218): a take that starts must still
    // record them, so the devices open again for it. A refusal leaves them "not recording", as for anybody whose microphone is closed.
    if (this.hungUp && this.session.take.state === "recording" && this.mode === "recorded" && this.isActive && !this.ended && this.recordingKinds.length === 0) await this.requestPermissions();
    const facts = this.takeFacts();
    const decision = this.takes.decide(this.session.take, facts);
    this.logAutoStart(decision.start, facts);
    if (decision.adopt) this.runTake = this.session.take.number;
    if (decision.stop) await this.stopRecorders("takeStopped");
    if (decision.start) await this.runStart("take");
  }

  /** The decision of the take follower for this device, with what is missing, once per change: why a device did or did not start with the take is in the manifest. */
  private logAutoStart(start: boolean, facts: TakeFacts): void {
    const take = this.session.take;
    if (take.state !== "recording" || facts.mode !== "recorded" || facts.status !== "active" || facts.recording || facts.runOpen) return;
    const missing = this.missingToStartKeys;
    const key = `${take.number}:${start}:${missing.join(",")}`;
    if (key === this.autoStartKey) return;
    this.autoStartKey = key;
    this.logCapture({ event: "autoStart", decision: start ? "start" : "wait", missing });
  }

  /**
   * A take is running and this participant became ready (the microphone opened after the take began, as happens to somebody who
   * joins a running take): they start recording by themselves, without a "Start recording" click.
   */
  private syncTakeStart(): void {
    const take = this.session.take;
    if (!this.activated || this.takeStartQueued || take.state !== "recording" || this.takes.hasAttempted(take.number)) return;
    if (this.mode !== "recorded" || !this.isActive || this.ended || this.starting || this.recordingKinds.length > 0 || this.missingToStart.length > 0) return;
    this.takeStartQueued = true;
    void this.enqueue(() => this.followTake()).finally(() => {
      this.takeStartQueued = false;
    });
  }

  /** Host with "start the take by itself" on: the first take starts as soon as a second person has a seat. */
  private syncAutoTake(): void {
    if (this.autoTakeAsked || !this.isHost || !this.session.loaded || this.ended || !this.isActive) return;
    if (!autoTakeDue({ settings: this.session.settings, take: this.session.take, seatsUsed: this.session.seatsUsed })) return;
    this.autoTakeAsked = true;
    void this.startTake();
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work).catch((error: unknown) => {
      if (!this.disposed) this.notice("error", t("err.generic", { message: error instanceof Error ? error.message : String(error) }));
    });
    this.queue = next;
    return next;
  }

  // ---- devices -----------------------------------------------------------

  private async recoverRecordings(): Promise<void> {
    if (this.mode !== "recorded") return;
    await this.recover();
  }

  /** Finds recordings left in OPFS (also from a tab that was killed) and resumes their upload. */
  private async recover(): Promise<void> {
    try {
      this.recordings = (await this.env.listRecordings(this.sid)).filter((rec) => rec.meta.participantId === this.creds.participantId);
    } catch (error) {
      this.notice("warn", t("err.generic", { message: error instanceof Error ? error.message : "OPFS" }));
      return;
    }
    let unfinished = 0;
    for (const recording of this.recordings) {
      const { meta } = recording;
      if (meta.state === "recording") {
        // The tab that owned this recorder is gone: close the recording where it ends.
        meta.state = "stopped";
        meta.endReason = "crash";
        meta.endClientMs = null;
        await recording.saveMeta();
      }
      if (!meta.complete) unfinished += 1;
      this.uploader.add(recording);
    }
    this.recoveredCount = unfinished;
    this.recoveredIds = new Set(this.recordings.filter((rec) => !rec.meta.complete).map((rec) => rec.meta.recordingId));
  }

  private async refreshDevices(): Promise<void> {
    try {
      this.devices = await this.env.listDevices();
    } catch {
      return;
    }
    // Re-run on every device change: the guess depends on what is plugged in.
    this.guess = guessHeadphones([...this.devices.mics, ...this.devices.outputs].map((d) => ({ kind: d.kind, label: d.label })));
    const next = followGuess({ headphones: this.headphones, auto: this.headphonesAuto }, this.guess.guess);
    this.headphones = next.headphones;
    this.headphonesAuto = next.auto;
    if (!this.devices.mics.some((d) => d.deviceId === this.micId)) this.micId = "";
    if (!this.devices.cameras.some((d) => d.deviceId === this.camId)) this.camId = "";
    this.notify();
  }

  /** Asks for the microphone (and the camera when wanted) and opens the previews. */
  async requestPermissions(): Promise<void> {
    this.deviceError = null;
    this.hungUp = false;
    const epoch = this.previewEpoch;
    try {
      await this.openPreviewMic();
      if (this.wantCamera) await this.openPreviewCamera().catch(() => undefined);
      if (epoch !== this.previewEpoch) return; // the devices were released while they opened: they are closed, nothing was granted to the page
      this.permission = "granted";
      this.logCapture({ event: "permission", result: "ok" });
    } catch (error) {
      const name = (error as DOMException).name;
      this.logCapture({ event: "permission", result: "failed", error: name });
      if (name === "NotAllowedError" || name === "SecurityError") this.permission = "denied";
      else this.deviceError = error instanceof Error ? error.message : String(error);
    }
    await this.refreshDevices();
  }

  private async openPreviewMic(): Promise<void> {
    const epoch = this.previewEpoch;
    this.stopLevel?.();
    this.micStream?.getTracks().forEach((track) => track.stop());
    // A device that is not recorded has no master audio to protect: it uses the browser's echo cancellation and noise suppression.
    const stream = await (this.mode === "callOnly" ? this.env.openProcessedMic(this.micId || undefined) : this.env.openMic(this.micId || undefined));
    if (epoch !== this.previewEpoch || this.disposed) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    // Two opens in flight (a device switch during the first open): the one that arrives second replaces, and ends, the first.
    this.stopLevel?.();
    if (this.micStream && this.micStream !== stream) this.micStream.getTracks().forEach((track) => track.stop());
    this.micStream = stream;
    this.micId = stream.getAudioTracks()[0]?.getSettings().deviceId ?? this.micId;
    this.stopLevel = this.env.watchLevel(stream, (level) => {
      this.level = level;
      this.levelListeners.forEach((listener) => listener(level));
    });
  }

  private async openPreviewCamera(): Promise<void> {
    const epoch = this.previewEpoch;
    this.camStream?.getTracks().forEach((track) => track.stop());
    const stream = await this.env.openCamera(this.camId || undefined);
    if (epoch !== this.previewEpoch || this.disposed) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    if (this.camStream && this.camStream !== stream) this.camStream.getTracks().forEach((track) => track.stop());
    this.camStream = stream;
    this.camId = stream.getVideoTracks()[0]?.getSettings().deviceId ?? this.camId;
    this.previewCamera = stream;
  }

  async selectMic(deviceId: string): Promise<void> {
    this.micId = deviceId;
    this.processedLatch = false; // a new device is checked afresh
    this.captureGaveUp = false;
    this.deviceError = null;
    try {
      await this.openPreviewMic();
    } catch (error) {
      this.deviceError = t("setup.deviceError", { message: error instanceof Error ? error.message : String(error) });
    }
    this.notify();
  }

  async selectCamera(deviceId: string): Promise<void> {
    this.camId = deviceId;
    this.deviceError = null;
    try {
      await this.openPreviewCamera();
    } catch (error) {
      this.deviceError = t("setup.deviceError", { message: error instanceof Error ? error.message : String(error) });
    }
    this.notify();
  }

  async setWantCamera(value: boolean): Promise<void> {
    this.wantCamera = value;
    if (!value) {
      this.camStream?.getTracks().forEach((track) => track.stop());
      this.camStream = null;
      this.previewCamera = null;
    } else if (this.permission === "granted") {
      await this.openPreviewCamera().catch(() => undefined);
    }
    this.notify();
  }

  // ---- the conversation without the recording setup -----------------------------

  /** "Join the conversation": asks for the microphone (and camera when wanted) itself and joins the call. */
  async joinConversation(): Promise<void> {
    const call = this.call;
    if (!call || call.state !== "off" || !this.isActive || this.ended) return;
    this.hungUp = false;
    if (this.permission !== "granted") await this.requestPermissions();
    if (this.permission !== "granted") return;
    await call.join();
  }

  /**
   * The red button: leaves the conversation and lets the devices go. The call's clones stop at once; the preview microphone and camera
   * (and a screen share nobody records) stop with them, because the browser keeps its recording light lit for as long as the page holds
   * a device (S-1218). While this participant records, the recorders own the devices: they end with the run (`stopRecorders`).
   */
  async leaveCall(): Promise<void> {
    this.hungUp = true;
    const left = this.call?.leave();
    if (!this.recorders.some((recorder) => recorder.active && recorder.kind === "screen")) this.screen.stop();
    if (this.recordingKinds.length === 0 && !this.starting) this.dropDevices();
    this.notify();
    await left;
  }

  /** The previews end and the page no longer holds the permission: the setup panel offers "Allow" again, which opens them. */
  private dropDevices(): void {
    this.releasePreview();
    this.permission = "unknown";
  }

  // ---- headphones --------------------------------------------------------

  setHeadphones(value: Headphones): void {
    this.headphones = value;
    this.headphonesAuto = false;
    this.notify();
  }

  async runBleedTest(): Promise<void> {
    if (!this.micStream || this.bleedBusy) return;
    this.bleedBusy = true;
    this.bleed = null;
    this.notify();
    try {
      await this.env.unlockAudio();
      this.bleed = await measureBleed(this.micStream);
      if (this.bleed.verdict === "bleed" && this.headphones === "yes" && this.headphonesAuto) {
        this.headphones = "unset"; // the measurement contradicts the guess
        this.headphonesAuto = false;
      }
    } finally {
      this.bleedBusy = false;
      this.notify();
    }
  }

  // ---- storage -----------------------------------------------------------

  /** Reads what the browser lets this app store (`navigator.storage.estimate()`: the origin's quota and usage, not the disk) and whether it is persistent. */
  async refreshStorage(): Promise<void> {
    try {
      const estimate = await navigator.storage.estimate();
      const quota = estimate.quota ?? 0;
      const usage = estimate.usage ?? 0;
      this.storage = { quota, usage, free: Math.max(0, quota - usage) };
      this.persisted = (await navigator.storage.persisted?.()) ?? null;
    } catch {
      this.storage = null;
    }
    this.notify();
  }

  /**
   * Asks the browser to keep this app's storage under disk pressure (`navigator.storage.persist()`), once per recording run: the person
   * has just chosen to record, and Chrome answers by itself, without a prompt, from how they use the site. The answer is shown in the
   * setup panel; a refusal changes nothing else (what is uploaded leaves the device anyway).
   */
  private async requestPersistence(): Promise<void> {
    try {
      this.persisted = (await navigator.storage.persisted?.()) || ((await navigator.storage.persist?.()) ?? false);
    } catch {
      return; // a browser without the call: the state stays as last read
    }
    this.notify();
  }

  /**
   * What the browser storage refuses while recording: the bytes held in this tab's memory until they upload, and why; null when it takes
   * every write. A recording that stopped counts only while it still holds bytes.
   */
  get storageHold(): { bytes: number; full: boolean; message: string } | null {
    const running = new Set(this.recorders.filter((recorder) => recorder.active).map((recorder) => recorder.recording));
    if (this.studioRecorder?.active) running.add(this.studioRecorder.recording);
    const holding = this.recordings.filter((recording) => recording.writeError !== null && (running.has(recording) || recording.heldBytes > 0));
    if (holding.length === 0) return null;
    const error = holding[0]!.writeError;
    return { bytes: holding.reduce((sum, recording) => sum + recording.heldBytes, 0), full: isQuotaError(error), message: error instanceof Error ? error.message : String(error) };
  }

  private rateOf(recorders: readonly RecorderLike[]): number {
    const now = clientNowMs();
    return recordingRate(recorders.map((recorder) => ({ kind: recorder.kind, bytes: recorder.recording.totalBytes, seconds: recorder.recording.meta.startClientMs > 0 ? (now - recorder.recording.meta.startClientMs) / 1000 : 0 })));
  }

  private async checkStorageWhileRecording(): Promise<void> {
    await this.refreshStorage();
    if (!this.storage) return;
    const running = this.recorders.filter((recorder) => recorder.active);
    const studio = this.studioRecorder;
    const rate = this.rateOf(studio ? [...running, studio] : running);
    if (studio && liveStorageLevel(this.storage.free, rate) === "critical") {
      // The studio recording writes as much as the camera one. It goes first, so that a full browser storage never stops a raw recording.
      this.studioStorageBlock = true;
      this.notice("warn", t("studio.storageLow"));
      this.syncStudioRecorder();
    }
    const shown = this.studioStorageBlock ? this.rateOf(running) : rate;
    this.liveStorage = { level: liveStorageLevel(this.storage.free, shown), free: this.storage.free, minutes: minutesAt(this.storage.free, shown) };
    this.notify();
  }

  // ---- recording ---------------------------------------------------------

  /**
   * Starts recording for a take that is running: the late start of somebody who was not ready when it began (the "Start recording"
   * button of the take banner). A participant who is ready records by themselves when the take starts. The screen is recorded only when it is already shared (there is no picker here, ADR D8).
   */
  start(): Promise<void> {
    // Nothing is recorded outside a take: without one, "start" is not an action this participant has.
    if (this.session.take.state !== "recording") return Promise.resolve();
    // A run that is open (the camera records, the microphone was lost) only needs its microphone back: a second camera recorder would double the picture.
    // That is a recovery, which takes the queue itself for the step that starts the recorder: it must not run inside the queue.
    if (this.phase === "recording") return this.recoverMic("manual", this.micId);
    return this.enqueue(async () => {
      await this.runStart("manual");
    });
  }

  /** True when audio is recorded, or was started now. False: nothing started (the reason is a notice, or the participant is not ready). */
  private async runStart(startedBy: StartReason): Promise<boolean> {
    if (this.mode !== "recorded" || !this.isActive || this.ended || this.disposed) return false;
    if (this.recordingKinds.includes("audio")) return true;
    if (this.starting || this.missingToStart.length > 0) return false;
    this.starting = true;
    const take = this.session.take;
    this.runTake = take.state === "recording" ? take.number : null;
    if (this.runTake !== null) this.takes.markAttempted(this.runTake);
    this.notify();
    try {
      void this.env.unlockAudio().catch(() => undefined);
      const mic = await this.liveStream("audio");
      const camera = this.wantCamera && this.devices.cameras.length > 0 ? await this.liveStream("camera").catch(() => null) : null;
      const screen = this.screen.recordingStream(); // a clone of the share: the call and the recorder never share a track

      for (const [kind, stream] of [["audio", mic], ["camera", camera], ["screen", screen]] as const) {
        if (stream && !this.env.pickMime(kind)) {
          stream.getTracks().forEach((track) => track.stop());
          this.notice("error", t("err.codec", { kind: t(`rec.track.${kind}`) }));
          if (kind === "audio") throw new Error(t("err.codec", { kind: t("rec.track.audio") }));
        }
      }

      // Clock handshake right before the recorders start: the start time of each
      // track is converted to server time with this offset.
      let best: { offsetMs: number; rttMs: number };
      try {
        await this.clock.handshake(5);
        best = this.clock.best();
      } catch {
        // Local-first: an unreachable collector must not stop the recording. The offset is marked
        // unknown (huge round trip) and later periodic samples let post-production fix the start time.
        best = this.clock.hasSamples() ? this.clock.best() : { offsetMs: 0, rttMs: UNKNOWN_RTT_MS };
        this.notice("warn", t("err.clockUnavailable"));
      }
      const samples = this.clock.samples.slice(-5);
      const make = (kind: TrackKind, stream: MediaStream): Promise<RecorderLike> => this.startRecorder(kind, stream, best, samples, startedBy);

      const wanted: [TrackKind, MediaStream][] = [["audio", mic]];
      if (camera) wanted.push(["camera", camera]);
      if (screen && this.env.pickMime("screen")) wanted.push(["screen", screen]);
      const results = await Promise.allSettled(wanted.map(([kind, stream]) => make(kind, stream)));
      const started = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      const audioFailed = results[0]?.status === "rejected";
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
          this.notice("error", t("err.start", { message: `${t(`rec.track.${wanted[index]?.[0] ?? "audio"}`)}: ${message}` }));
        }
      });
      if (audioFailed || started.length === 0) {
        await Promise.all(started.map((recorder) => recorder.stop("error")));
        wanted.forEach(([, stream]) => stream.getTracks().forEach((track) => track.stop()));
        this.runTake = null;
        this.audioStartFailed(startedBy);
        return false;
      }

      this.recorders = [...this.recorders, ...started];
      for (const recorder of started) {
        this.adopt(recorder);
        const stream = wanted.find(([kind]) => kind === recorder.kind)?.[1];
        // The mic and camera previews were handed to the recorders: reopen them on the next setup.
        if (stream === this.micStream) this.micStream = null;
        if (stream === this.camStream) {
          this.camStream = null;
          this.previewCamera = null;
        }
      }
      this.stopLevel?.();
      this.stopLevel = null;
      this.phase = "recording";
      this.startedAtMs = clientNowMs();
      this.clock.startPeriodic();
      this.storageTimer = window.setInterval(() => void this.checkStorageWhileRecording(), 15_000);
      void this.checkStorageWhileRecording();
      void this.acquireWakeLock();
      void this.requestPersistence();
      await this.markNow("start-beep");
      this.notify();
      return true;
    } catch (error) {
      this.runTake = null;
      this.notice("error", t("err.start", { message: error instanceof Error ? error.message : String(error) }));
      this.audioStartFailed(startedBy);
      return false;
    } finally {
      this.starting = false;
      this.notify();
    }
  }

  /** The stream for a kind: the preview stream when still live, otherwise a fresh one. */
  private async liveStream(kind: "audio" | "camera"): Promise<MediaStream> {
    const existing = kind === "audio" ? this.micStream : this.camStream;
    if (existing && existing.getTracks().every((track) => track.readyState === "live")) return existing;
    const epoch = this.previewEpoch;
    const stream = kind === "audio" ? await this.env.openMic(this.micId || undefined) : await this.env.openCamera(this.camId || undefined);
    if (this.disposed || epoch !== this.previewEpoch) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error("the devices were released");
    }
    if (kind === "audio") this.micStream = stream;
    else this.camStream = stream;
    return stream;
  }

  private startRecorder(kind: TrackKind, stream: MediaStream, clock: { offsetMs: number; rttMs: number }, clockSamples: ClockSample[], startedBy: StartReason, studio?: StudioTrackInfo, cameraOffset?: () => Promise<number | null>): Promise<RecorderLike> {
    return this.env.startRecorder({
      kind,
      stream,
      sessionId: this.sid,
      participantId: this.creds.participantId,
      clock: { offsetMs: clock.offsetMs, rttMs: clock.rttMs },
      clockSamples,
      settings: this.env.streamSettings(stream),
      startedBy,
      ...(studio ? { studio } : {}),
      ...(cameraOffset ? { cameraOffset } : {}),
      ...(this.session.take.state === "recording" ? { take: this.session.take.number } : {}),
      onTrackEvent: (event, atClientMs) => this.logCapture({ event: event === "mute" ? "trackMute" : "trackUnmute" }, atClientMs),
      onEnded: (recorder, reason) => this.onRecorderEnded(recorder, reason),
      onError: (recorder, error, cause) =>
        this.notice(
          "error",
          cause === "storage" ? t("err.disk", { kind: t(`rec.track.${recorder.kind}`) }) : t("err.recorder", { message: error instanceof Error ? error.message : String(error) }),
        ),
    });
  }

  /** A started recorder joins the take: it is listed, saved and uploaded like the others. */
  private adopt(recorder: RecorderLike): void {
    if (recorder.kind === "audio" && !this.recovering) this.micLoss = null; // the microphone records again (a start of the take, or the Start button)
    if (recorder.kind === "camera") this.studio.noteCameraStart(recorder.recording.meta.startCallClientMs); // a studio segment is placed beside the frames this recording began with
    this.recordings = [...this.recordings, recorder.recording];
    recorder.recording.onChange(() => this.notifyProgress());
    this.uploader.add(recorder.recording);
  }

  // ---- screen sharing: one capture for the call and, during a take, the recording ------

  /** What the Share screen and Stop sharing buttons may do now. */
  get screenControls(): ScreenControls {
    const inConversation = this.isActive && !this.ended && (this.call?.connected === true || this.recordingKinds.length > 0);
    return screenControls(inConversation, this.screen.sharing, this.screen.busy);
  }

  /** The shared screen, or null. The call publishes a clone of it; a screen recorder reads another clone while a take is recorded. */
  get screenStream(): MediaStream | null {
    return this.screen.stream;
  }

  /** Opens the picker (needs the click that calls this) and shares the screen. It is recorded only while this participant records. */
  async shareScreen(): Promise<void> {
    if (!this.screenControls.share) return;
    const { stream, denied } = await this.screen.start(() => this.screenControls.share || this.screen.busy);
    if (denied) this.notice("warn", t("err.screenDenied"));
    if (!stream) return;
    this.notices = this.notices.filter((item) => item.text !== t("rec.screenEnded"));
    if (this.phase === "recording") await this.startScreenRecorder();
    this.notify();
  }

  /** Ends the share: the call unpublishes it and the screen recorder (if any) ends its segment. The take goes on. */
  async stopSharing(): Promise<void> {
    this.screen.stop();
    await this.stopScreenRecorders();
    this.notify();
  }

  private async stopScreenRecorders(): Promise<void> {
    await Promise.all(this.recorders.filter((recorder) => recorder.kind === "screen" && recorder.active).map((recorder) => recorder.stop("stopped")));
    this.notify();
  }

  /** Starts a screen recorder (a new segment) from the share while this participant records. */
  private async startScreenRecorder(): Promise<void> {
    if (this.phase !== "recording" || this.recorders.some((recorder) => recorder.kind === "screen" && recorder.active)) return;
    const stream = this.screen.recordingStream();
    if (!stream) return;
    try {
      if (!this.env.pickMime("screen")) {
        stream.getTracks().forEach((track) => track.stop());
        this.notice("error", t("err.codec", { kind: t("rec.track.screen") }));
        return;
      }
      const best = this.clock.hasSamples() ? this.clock.best() : { offsetMs: 0, rttMs: UNKNOWN_RTT_MS };
      const recorder = await this.startRecorder("screen", stream, best, this.clock.samples.slice(-5), "share");
      this.recorders = [...this.recorders, recorder];
      this.adopt(recorder);
      // the take was stopped while the recorder started: keep what it has and close it with the rest
      if (this.phase !== "recording") await recorder.stop("stopped");
      else void this.checkStorageWhileRecording();
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      this.notice("error", t("err.start", { message: `${t("rec.track.screen")}: ${error instanceof Error ? error.message : String(error)}` }));
    }
  }

  private onRecorderEnded(recorder: RecorderLike, reason: EndReason): void {
    const micLost = recorder.kind === "audio" && (reason === "trackEnded" || reason === "trackMuted" || reason === "stalled");
    if (recorder.kind === "audio" && (reason === "trackEnded" || reason === "stalled")) this.logCapture({ event: reason });
    // The take goes on without this microphone: it is opened again and recorded as the next segment. The run stays open meanwhile.
    const recover = micLost && this.micRecoverable();
    if (reason === "trackEnded" && !recover) {
      this.notice("warn", recorder.kind === "screen" ? t("rec.screenEnded") : t("rec.trackEnded", { kind: t(`rec.track.${recorder.kind}`) }));
    }
    if (recover) void this.recoverMic(reason === "trackMuted" ? "trackMuted" : reason === "stalled" ? "stalled" : "trackEnded");
    else if (!takeContinues(this.recorders) && this.phase === "recording" && this.endRun()) void this.afterRun();
    this.notify();
  }

  // ---- microphone recovery -------------------------------------------------

  /** A take runs and this participant is in it: a microphone that stops recording should be brought back. */
  private micRecoverable(): boolean {
    return this.mode === "recorded" && this.isActive && !this.ended && !this.disposed && this.session.take.state === "recording" && !this.recordingKinds.includes("audio");
  }

  private clearMicLoss(): void {
    this.micLoss = null;
    this.micBudget.reset();
  }

  /** Records a step of keeping the microphone recorded; it goes to the manifest (see `CaptureEvent`). */
  private logCapture(event: Omit<CaptureEvent, "id" | "atClientMs" | "offsetMs" | "kind">, atClientMs = clientNowMs()): void {
    this.captureSeq += 1;
    this.captureLog.push({
      id: `${this.creds.participantId}-${this.captureSeq}-${Math.round(atClientMs)}`,
      atClientMs,
      offsetMs: this.clock.hasSamples() ? this.clock.best().offsetMs : 0,
      ...event,
    });
    void this.flushCaptureLog();
  }

  /** Sends what the collector has not got yet. A failure keeps the events for the next flush (the next event, the end of the run). */
  private async flushCaptureLog(): Promise<void> {
    if (this.captureFlushing || this.captureSent >= this.captureLog.length || !this.isActive) return; // the collector takes events from seated participants only
    this.captureFlushing = true;
    let sent = false;
    try {
      const batch = this.captureLog.slice(this.captureSent);
      await this.api.captureEvents(batch);
      this.captureSent += batch.length;
      sent = true;
    } catch {
      // kept for the next flush (the next event): a failed send is not retried in a loop
    } finally {
      this.captureFlushing = false;
    }
    if (sent && this.captureSent < this.captureLog.length && !this.disposed) void this.flushCaptureLog();
  }

  /** Brings a lost microphone back. One run at a time: a loss that arrives while one is going on is part of it. `chosenId` is a microphone the participant picked. */
  private recoverMic(trigger: CaptureTrigger, chosenId?: string): Promise<void> {
    if (this.recovering) return chosenId === undefined ? this.recovering : this.recovering.then(() => this.recoverMic(trigger, chosenId));
    const run = this.runRecovery(trigger, chosenId).finally(() => {
      this.recovering = null;
      this.notify();
    });
    this.recovering = run;
    return run;
  }

  private async runRecovery(trigger: CaptureTrigger, chosenId?: string): Promise<void> {
    const manual = chosenId !== undefined;
    const startedBy: StartReason = manual ? "manual" : "recovery";
    if (!manual) this.logCapture({ event: "lost", trigger });
    const budget = manual ? 1 : this.micBudget.remaining(this.env.now());
    const firstAttempt = this.micBudget.used + 1;
    this.micLoss = { trigger, state: "retrying", attempt: Math.min(firstAttempt, MAX_ATTEMPTS) };
    this.notify();
    if (budget === 0) {
      // a device that flaps: the attempts of this run are spent
      this.logCapture({ event: "reacquire", trigger, attempt: this.micBudget.used, result: "gaveUp" });
      this.giveUpMic(trigger);
      return;
    }
    const report = (attempt: AttemptReport): void => {
      if (!manual) this.micBudget.spend();
      this.logCapture({ event: "reacquire", trigger: manual ? "manual" : trigger, attempt: attempt.attempt, device: attempt.device, result: attempt.result, ...(attempt.error ? { error: attempt.error } : {}) });
      if (attempt.result === "failed" && this.micLoss) {
        this.micLoss = { ...this.micLoss, attempt: Math.min(attempt.attempt + 1, MAX_ATTEMPTS) };
        this.notify();
      }
    };
    const result = await reacquireMic(
      {
        acquire: (deviceId) => this.acquireMic(deviceId, startedBy),
        micIds: async () => (await this.env.listDevices()).mics.map((device) => device.deviceId),
        sleep: (ms) => this.env.sleep(ms),
        wanted: () => this.micRecoverable(),
        report,
      },
      { preferredId: this.micId || undefined, ...(manual ? { chosenId } : {}), budget, firstAttempt },
    );
    if (result.outcome === "ok") {
      this.micBudget.segmentStarted(this.env.now());
      this.micLoss = null;
      this.notify();
    } else if (result.outcome === "gaveUp") {
      this.giveUpMic(trigger);
    } else {
      this.micLoss = null;
    }
  }

  /** The attempts are used up: the participant is told, and the setup microphone opens again so they can pick one. The take and the other recorders go on. */
  private giveUpMic(trigger: CaptureTrigger): void {
    if (!this.micRecoverable()) {
      this.micLoss = null; // the take ended while the last attempt ran: nothing to tell
      this.notify();
      return;
    }
    this.micIdsAtGiveUp = this.micIdSignature();
    this.micLoss = { trigger, state: "failed", attempt: Math.min(Math.max(this.micBudget.used, 1), MAX_ATTEMPTS) };
    this.notify();
    if (!this.micStream) void this.requestPermissions().then(() => this.notify());
  }

  /** Opens the microphone and records it as a new segment: into the open run (the camera is still recording), or as a fresh start of the take. Throws when it cannot. */
  private async acquireMic(deviceId: string | undefined, startedBy: StartReason): Promise<void> {
    const stream = await this.env.openMic(deviceId);
    this.permission = "granted";
    await this.enqueueResult(async () => {
      if (!this.micRecoverable()) {
        stream.getTracks().forEach((track) => track.stop());
        throw new MicNotWanted();
      }
      if (this.phase === "recording") {
        await this.attachAudio(stream, startedBy);
        return;
      }
      this.micStream = stream;
      this.micId = stream.getAudioTracks()[0]?.getSettings().deviceId ?? this.micId;
      if (!(await this.runStart(startedBy))) throw new Error("recording did not start");
    });
  }

  private async attachAudio(stream: MediaStream, startedBy: StartReason): Promise<void> {
    try {
      if (!this.env.pickMime("audio")) throw new Error(t("err.codec", { kind: t("rec.track.audio") }));
      const best = this.clock.hasSamples() ? this.clock.best() : { offsetMs: 0, rttMs: UNKNOWN_RTT_MS };
      const recorder = await this.startRecorder("audio", stream, best, this.clock.samples.slice(-5), startedBy);
      this.micId = stream.getAudioTracks()[0]?.getSettings().deviceId ?? this.micId;
      this.recorders = [...this.recorders, recorder];
      this.adopt(recorder);
      if (this.micStream === stream) this.micStream = null;
      // the take was stopped while the recorder started: keep what it has and close it with the rest
      if (this.session.take.state !== "recording") await recorder.stop("takeStopped");
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      throw error;
    }
  }

  /** The participant picked a microphone after theirs was lost: it is recorded as the next segment of the take. */
  async chooseMic(deviceId: string): Promise<void> {
    this.micId = deviceId;
    await this.recoverMic("manual", deviceId);
  }

  private micIdSignature(): string {
    return this.devices.mics.map((mic) => mic.deviceId).sort().join(",");
  }

  /** A microphone that was plugged in or out is a reason to try again for somebody whose retries were used up. Opening a device can fire the same event: only a changed set of microphones counts. */
  private retryOnDeviceChange(): void {
    if (this.micLoss?.state !== "failed" || this.recovering || !this.micRecoverable() || this.micIdSignature() === this.micIdsAtGiveUp) return;
    this.micBudget.reset();
    void this.recoverMic("deviceChange");
  }

  /** The microphones that are not being recorded during the take, for the host (see `MicWatch`). */
  get micAlerts(): MicAlert[] {
    return this.micWatch.update(this.roster, this.session.take.state === "recording" && !this.ended, this.env.now());
  }

  /** The host's view re-reads the alerts while a take runs: the grace period ends without any event arriving. */
  private syncMicWatchTimer(): void {
    const needed = this.isHost && this.session.take.state === "recording" && !this.ended && !this.disposed;
    if (needed && this.micWatchTimer === null) this.micWatchTimer = window.setInterval(() => this.notify(), 2_000);
    else if (!needed && this.micWatchTimer !== null) {
      window.clearInterval(this.micWatchTimer);
      this.micWatchTimer = null;
    }
  }

  private enqueueResult<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /** An audio recorder could not start for the take: the other recorders were stopped. The start is retried a bounded number of times, and the host is told. */
  private audioStartFailed(startedBy: StartReason): void {
    // a failed attempt of a recovery is counted by the recovery itself
    if (startedBy === "recovery" || this.recovering || !this.micRecoverable()) return;
    void this.recoverMic("startFailed");
  }

  /** The local recording run is over (nothing records any more): timers and locks are released. False when no run was going. */
  private endRun(): boolean {
    if (this.phase !== "recording") return false;
    this.phase = this.ended ? "finished" : "setup";
    this.runTake = null;
    void this.stopStudioRecorder("stopped"); // the run is over: the studio recording ends with it
    this.recorders = [];
    this.highlights = [];
    this.startedAtMs = null;
    this.lastPresence = "";
    this.clock.stopPeriodic();
    if (this.storageTimer !== null) window.clearInterval(this.storageTimer);
    this.storageTimer = null;
    void this.wakeLock?.release().catch(() => undefined);
    this.wakeLock = null;
    this.liveStorage = null;
    this.clapUntilMs = 0;
    return true;
  }

  /** Stops this participant's own recording (the Stop button, after the view's confirmation). The conversation goes on. */
  async stopMine(reason: EndReason = "stopped"): Promise<void> {
    await this.stopRecorders(reason);
  }

  private async stopRecorders(reason: EndReason): Promise<void> {
    const active = this.recorders.filter((recorder) => recorder.active);
    // A removed participant cannot reach the clock any more: waiting for a sample would only delay the stop.
    if (active.length > 0 && reason !== "removed") await this.clock.finalSample();
    void this.stopStudioRecorder(reason); // beside the raw recorders, not awaited: a studio encoder that is slow to stop delays nothing else
    await Promise.all(active.map((recorder) => recorder.stop(reason)));
    const wasRecording = this.endRun();
    this.clearMicLoss();
    void this.flushCaptureLog();
    if (this.ended) {
      this.phase = "finished";
      this.releasePreview();
    } else if (wasRecording && this.isActive) {
      await this.afterRun();
    }
    this.notify();
  }

  private releasePreview(): void {
    this.previewEpoch++;
    this.stopLevel?.();
    this.stopLevel = null;
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micStream = null;
    this.camStream?.getTracks().forEach((track) => track.stop());
    this.camStream = null;
    this.previewCamera = null;
    this.studio.release(); // its clone of the camera is a live track too
    this.level = 0;
  }

  /** The run is over: the previews open again for the next take, unless the person left the conversation meanwhile (then the devices stay released). */
  private async afterRun(): Promise<void> {
    if (this.hungUp) this.dropDevices();
    else await this.reopenDevices();
  }

  /** After a recording run the devices are free again: open the previews for the next take, with the call still connected. */
  private reopenDevices(): Promise<void> {
    this.reopening ??= this.requestPermissions().finally(() => {
      this.reopening = null;
      this.notify();
    });
    return this.reopening;
  }

  private async markNow(kind: "start-beep" | "host-beep", atClientMs?: number): Promise<void> {
    const info = this.env.playBeep(atClientMs);
    this.clapUntilMs = Math.max(this.clapUntilMs, atClientMs ?? clientNowMs()) + 8000;
    window.setTimeout(() => this.notify(), Math.max(0, this.clapUntilMs - clientNowMs()) + 50);
    const id = `${kind}-${Math.round(info.atClientMs)}`;
    for (const recorder of this.recorders.filter((r) => r.active)) {
      recorder.recording.meta.markers.push({ id, kind, atClientMs: info.atClientMs, outputLatencyMs: info.outputLatencyMs });
      await recorder.recording.saveMeta();
    }
  }

  private onMarker(marker: MarkerEvent): void {
    if (this.recordingKinds.length === 0) return;
    const atClientMs = marker.atServerMs - this.clock.best().offsetMs;
    void this.markNow("host-beep", atClientMs);
  }

  /** Highlights flagged on this device during the current take, as seconds since the take started. */
  highlights: number[] = [];

  /** Flags this moment in every active track (key M or the button); post-production uses it to suggest clips. */
  async markHighlight(): Promise<void> {
    const active = this.recorders.filter((recorder) => recorder.active);
    if (active.length === 0) return;
    const atClientMs = clientNowMs();
    const id = `highlight-${Math.round(atClientMs)}`;
    this.highlights.push((atClientMs - (this.startedAtMs ?? atClientMs)) / 1000);
    for (const recorder of active) {
      recorder.recording.meta.markers.push({ id, kind: "highlight", atClientMs, outputLatencyMs: null });
      await recorder.recording.saveMeta();
    }
    this.notify();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key.toLowerCase() !== "m" || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
    void this.markHighlight();
  };

  async hostBeep(): Promise<void> {
    await this.env.unlockAudio();
    await this.api.marker().catch(() => this.notice("error", t("err.server")));
  }

  // ---- recordings on this device ----------------------------------------

  async download(recording: LocalRecording): Promise<void> {
    const blob = await recording.toBlob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${recording.meta.kind}-${new Date(recording.meta.startClientMs).toISOString().replace(/[:.]/g, "-")}.${recordingExtension(recording.meta.mime)}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  async deleteLocal(recording: LocalRecording): Promise<void> {
    this.uploader.cancel(recording);
    this.recorders = this.recorders.filter((recorder) => recorder.recording !== recording);
    await recording.remove();
    this.recordings = this.recordings.filter((item) => item !== recording);
    await this.refreshStorage();
  }

  // ---- leaving -----------------------------------------------------------

  /** True when this participant may leave: nothing of theirs records or is still uploading (leaving would strand it). */
  get canLeave(): boolean {
    return this.isActive && this.recordingKinds.length === 0 && !this.starting && !this.uploader.busy();
  }

  /** "Leave the session": frees the seat. Only possible when `canLeave`; what was recorded stays in the session. */
  async leaveSession(): Promise<void> {
    if (!this.canLeave) return;
    await this.leave();
  }

  /** Leaves the lobby: the person who waits to be let in changes their mind. */
  async leaveLobby(): Promise<void> {
    if (this.session.status === "waiting") await this.leave();
  }

  /**
   * "Ask to join again" for somebody who left the lobby: a new join through the invite link kept in this browser, which waits in the
   * lobby again (or is locked out, or full, like any new person). The old participant stays what it was. True when the join worked:
   * the new credentials are saved and the page has to load the room afresh.
   */
  async askToJoinAgain(): Promise<boolean> {
    const invite = this.creds.inviteToken;
    if (!invite) {
      this.notice("error", t("join.invalid"));
      return false;
    }
    try {
      const joined = await publicApi.join(this.sid, invite, this.creds.name);
      saveCredentials(this.sid, { participantId: joined.participantId, participantToken: joined.participantToken, name: this.creds.name, host: false, inviteToken: invite });
      return true;
    } catch (error) {
      this.notice("error", error instanceof ApiError && error.status === 401 ? t("join.invalid") : describeError(error, t));
      return false;
    }
  }

  private async leave(): Promise<void> {
    try {
      await this.api.leave();
    } catch (error) {
      this.notice("error", describeError(error, t));
      return;
    }
    this.session.status = "left";
    await this.leaveForGood("left");
    this.events?.close();
    this.notify();
  }

  /** "Join the room again" after leaving (or after the seat was released as abandoned): a seat, a fresh token, the event stream and the devices again. */
  async rejoin(): Promise<void> {
    if (this.session.status !== "left") return;
    try {
      const joined = await this.api.rejoin();
      this.api.token = joined.participantToken;
      saveCredentials(this.sid, { ...this.creds, participantToken: joined.participantToken });
    } catch (error) {
      this.notice("error", describeError(error, t));
      return;
    }
    this.events?.close();
    this.rearmDevices();
    this.activated = false;
    this.lastPresence = "";
    if (!(await this.loadSession())) return;
    this.connectEvents();
    if (this.isActive) await this.initActive();
    this.notify();
  }

  // ---- host --------------------------------------------------------------

  /** Runs one host request; a refusal or a failure becomes a notice and `null`. */
  private async hostAction<T>(request: () => Promise<T>): Promise<T | null> {
    try {
      return await request();
    } catch (error) {
      this.notice("error", describeError(error, t));
      return null;
    }
  }

  /** Starts a take for everybody who is in the session; ready participants start recording by themselves. */
  async startTake(): Promise<void> {
    const response = await this.hostAction(() => this.api.takeStart());
    if (response) this.applyTake(response.take);
  }

  /** Stops the take for everybody: every recorder ends with `takeStopped`, the session and the conversation go on. */
  async stopTake(): Promise<void> {
    const response = await this.hostAction(() => this.api.takeStop());
    if (response) this.applyTake(response.take);
  }

  async setLobby(lobby: boolean): Promise<void> {
    const response = await this.hostAction(() => this.api.updateSettings({ lobby }));
    if (response) this.session.settings = response.settings;
    this.notify();
  }

  async setAutoTake(autoTake: boolean): Promise<void> {
    const response = await this.hostAction(() => this.api.updateSettings({ autoTake }));
    if (response) this.session.settings = response.settings;
    this.notify();
  }

  async setLocked(locked: boolean): Promise<void> {
    const response = await this.hostAction(() => this.api.updateSettings({ locked }));
    if (response) this.session.settings = response.settings;
    this.notify();
  }

  async admit(participantId: string): Promise<void> {
    await this.hostAction(() => this.api.admit(participantId));
  }

  async deny(participantId: string): Promise<void> {
    await this.hostAction(() => this.api.deny(participantId));
  }

  async removeParticipant(participantId: string): Promise<void> {
    await this.hostAction(() => this.api.remove(participantId));
  }

  /** Removes the participant and ends their access: their links and tokens stop working. */
  async revokeParticipant(participantId: string): Promise<void> {
    await this.hostAction(() => this.api.revoke(participantId));
  }

  /** Replaces the invite link: every link sent earlier stops working, the host gets a new one. */
  async replaceInvite(): Promise<boolean> {
    const response = await this.hostAction(() => this.api.revokeInvite());
    if (!response) return false;
    this.creds.inviteToken = response.inviteToken;
    saveCredentials(this.sid, { ...this.creds, participantToken: this.api.token });
    this.notify();
    return true;
  }

  /** Asks the media server to mute one participant's microphone. They can unmute themselves; their recording is unaffected. */
  async muteParticipant(participantId: string): Promise<void> {
    const response = await this.hostAction(() => this.api.mute(participantId));
    if (!response) return;
    const name = this.roster.find((entry) => entry.participantId === participantId)?.name ?? "";
    const note = muteNotice(response, name);
    if (note) this.notice(note.kind, t(note.key, note.params));
  }

  async muteAll(): Promise<void> {
    const response = await this.hostAction(() => this.api.muteAll());
    if (!response) return;
    const note = muteAllNotice(response);
    if (note) this.notice(note.kind, t(note.key, note.params));
  }

  async endSession(force = false): Promise<void> {
    try {
      this.results = await this.api.end(force);
      this.ended = true;
      this.screen.stop();
      void this.call?.leave();
      await this.stopMine("sessionEnded");
      void this.pollResults();
    } catch (error) {
      this.notice("error", t("err.generic", { message: error instanceof Error ? error.message : String(error) }));
    }
    this.notify();
  }

  /** Host only: who still sends after a take. Polls the manifest while somebody does, so the host knows when it is safe to end the session. */
  uploads: ParticipantUpload[] = [];

  async pollUploads(): Promise<void> {
    if (!this.isHost || this.disposed || this.ended) return;
    if (this.uploadsTimer !== null) window.clearTimeout(this.uploadsTimer);
    this.uploadsTimer = null;
    try {
      this.uploads = uploadsFromManifest(await this.api.manifest());
    } catch {
      // the next change of a take or the next poll tries again; the host's own uploads are known locally
    }
    this.notify();
    if (this.uploads.some((upload) => upload.receiving > 0) && !this.disposed && !this.ended) {
      this.uploadsTimer = window.setTimeout(() => void this.pollUploads(), 4000);
    }
  }

  async pollResults(): Promise<void> {
    if (this.resultsTimer !== null) window.clearTimeout(this.resultsTimer);
    try {
      this.results = await this.api.manifest();
    } catch {
      this.results = null;
    }
    this.notify();
    const pending = this.results?.participants.some((p) => p.tracks.some((track) => track.status === "pending" || track.status === "receiving")) ?? true;
    if (pending && !this.disposed) this.resultsTimer = window.setTimeout(() => void this.pollResults(), 4000);
  }

  // ---- studio (ADR 0001, D17) --------------------------------------------
  //
  // The studio is a second consumer of the camera, like the call: the controller reads a clone of the raw camera track, never the
  // track itself, and the studio recording is a recorder of its own that is started, re-rated and stopped here without ever being
  // awaited by the raw recorders (a stuck studio encoder can delay nothing else).

  /** The studio of the session as this participant sees it, or null for plain tiles. Only a seated participant with a camera has one. */
  get studioChoice(): StudioId | null {
    return this.isActive && this.mode !== "unsupported" && this.wantCamera && this.devices.cameras.length > 0 ? this.session.settings.studio : null;
  }

  /** The studio seat this participant sits on (from the roster, which the collector fills for every seated participant). */
  get mySeat(): number {
    return this.roster.find((entry) => entry.participantId === this.creds.participantId)?.seat ?? 0;
  }

  /** What the Studio control shows: whether this browser can run the studio, where it stands, and the last measurements. */
  get studioState(): { available: boolean; running: boolean; fallback: StudioFallback | null; stats: StudioFrameStats | null } {
    return { available: this.env.createStudio !== undefined, running: this.studio.running, fallback: this.studio.fallback, stats: this.studio.stats };
  }

  /** The host picks the studio of the session (null: plain tiles). Everybody sees it by the settings event. */
  async setStudio(studio: StudioId | null): Promise<void> {
    const response = await this.hostAction(() => this.api.updateSettings({ studio }));
    if (response) this.session.settings = response.settings;
    this.notify();
  }

  /** This participant picks a seat. A seat somebody else holds is refused: the notice says so, the seat stays as it was. */
  async pickSeat(seat: number): Promise<void> {
    try {
      await this.api.setSeat(seat);
      this.roster = this.roster.map((entry) => (entry.participantId === this.creds.participantId ? { ...entry, seat } : entry));
    } catch (error) {
      if (error instanceof ApiError && error.code === "seat_taken") this.notice("warn", t("studio.seatTaken"));
      else this.notice("error", describeError(error, t));
    }
    this.notify();
  }

  /** The participant asks for the studio again after it fell back. */
  retryStudio(): void {
    this.studio.retry();
  }

  /** Keeps the studio controller and the studio recorder in line with the settings, the seat, the camera and the take. Idempotent: it runs on every change. */
  private syncStudio(): void {
    const choice = this.studioChoice;
    if (this.phase !== "recording") this.studioStorageBlock = false;
    this.studio.update({ studio: choice, seat: this.mySeat, camera: choice === null ? null : this.liveTrack("camera"), recording: this.phase === "recording" && this.mode === "recorded" });
    this.syncStudioRecorder();
    this.syncFallbackNotices();
  }

  private studioKey = "";
  /** Set when the disk runs low in a take: the studio recording is given up so that the raw recordings keep the space. Cleared when the take ends. */
  private studioStorageBlock = false;
  private studioBusy = false;
  private studioDirty = false;

  private syncStudioRecorder(): void {
    if (this.studioBusy) {
      this.studioDirty = true;
      return;
    }
    const want = this.studioStorageBlock ? null : this.studio.recording();
    const key = want ? `${want.info.id}:${want.info.seat}:${want.track.id}` : "";
    if (key === this.studioKey) return;
    this.studioBusy = true;
    void this.applyStudioRecorder(want, key).finally(() => {
      this.studioBusy = false;
      if (this.studioDirty) {
        this.studioDirty = false;
        this.syncStudioRecorder();
      }
    });
  }

  /** Stops the studio recorder that runs, if any, and starts the one that is wanted, if any. A studio or seat change is a new recording (a new segment). Never throws. */
  private async applyStudioRecorder(want: StudioRecordingWish | null, key: string): Promise<void> {
    this.studioKey = key;
    await this.stopStudioRecorder("stopped");
    if (!want || this.phase !== "recording") return;
    const take = this.runTake;
    // The recording output is closed and the frames already on their way to the track are let through before the recorder starts (see `StudioEngine.armRecording`).
    await want.arm();
    if (this.disposed || this.phase !== "recording" || this.runTake !== take) return;
    const clone = want.track.clone();
    try {
      if (!this.env.pickMime("studio")) throw new Error(t("err.codec", { kind: t("rec.track.studio") }));
      const best = this.clock.hasSamples() ? this.clock.best() : { offsetMs: 0, rttMs: UNKNOWN_RTT_MS };
      // The camera recording that runs now is the one this segment goes beside (`cameraOfSegment` makes the same choice from the files later).
      const cameraCallMs = [...this.recordings].reverse().find((recording) => recording.meta.kind === "camera" && recording.meta.state === "recording")?.meta.startCallClientMs ?? null;
      const cameraOffset = async (): Promise<number | null> => {
        const first = await want.begin(cameraCallMs);
        return first ? cameraOffsetMs(first) : null;
      };
      const recorder = await this.startRecorder("studio", new MediaStream([clone]), best, this.clock.samples.slice(-5), "take", want.info, cameraOffset);
      if (this.disposed || this.phase !== "recording" || this.runTake !== take) {
        // The take ended while the recorder was starting: there is nothing to stop at the right time any more, and a segment that began
        // after the take is no part of it. It is stopped, deleted and never declared, so no orphan or empty file reaches the manifest.
        await recorder.stop("stopped").catch(() => undefined);
        await recorder.recording.remove().catch(() => undefined);
        return;
      }
      this.studioRecorder = recorder;
      this.recordings = [...this.recordings, recorder.recording];
      recorder.recording.onChange(() => this.notifyProgress());
      this.uploader.add(recorder.recording);
      this.notify();
    } catch (error) {
      clone.stop();
      this.notice("warn", t("studio.recorderFailed", { message: error instanceof Error ? error.message : String(error) }));
    }
  }

  private async stopStudioRecorder(reason: EndReason): Promise<void> {
    const recorder = this.studioRecorder;
    this.studioRecorder = null;
    await recorder?.stop(reason).catch(() => undefined);
  }

  private fallbackSeen = new Map<string, string>();

  /**
   * Says in words where a studio stands for a participant that fell back: the participant's own, and (host) anybody's. One notice per
   * participant (the current level): a next step replaces the older notice, and a recovery removes it. The wording is only what is
   * true for that participant: a device that records nothing is never told that a recording goes on.
   */
  private syncFallbackNotices(): void {
    const own = this.studio.fallback;
    const facts = new Map<string, { fact: string; text: string }>();
    if (own) {
      const text = this.fallbackText("self", own, this.mode !== "recorded", "");
      if (text) facts.set(this.creds.participantId, { fact: `${own.level}:${own.reason}:${this.mode}`, text });
    }
    if (this.isHost) {
      for (const entry of this.roster) {
        if (entry.participantId === this.creds.participantId || !entry.studioFallback) continue;
        const text = this.fallbackText("other", entry.studioFallback, entry.callOnly === true, entry.name);
        if (text) facts.set(entry.participantId, { fact: `${entry.studioFallback.level}:${entry.studioFallback.reason}:${entry.callOnly === true}`, text });
      }
    }
    const previous = this.fallbackSeen;
    this.fallbackSeen = new Map([...facts].map(([pid, item]) => [pid, item.fact])); // before the notices: a notice calls `notify`, which comes back here
    for (const pid of previous.keys()) if (!facts.has(pid)) this.withdrawNotice(`studio-fallback:${pid}`);
    for (const [pid, item] of facts) if (previous.get(pid) !== item.fact) this.notice("warn", item.text, `studio-fallback:${pid}`);
  }

  /**
   * The words for one participant's fallback level, or null when there is nothing true to say. A device that records nothing (call only)
   * has no studio recording to lower or stop and no plain camera recording that goes on: it hears only that the studio is off in the call.
   */
  fallbackText(who: "self" | "other", fallback: StudioFallback, callOnly: boolean, name: string): string | null {
    if (callOnly && fallback.level !== "call-off") return null;
    const level = callOnly ? "call-only" : fallback.level;
    return t(`studio.fallback.${who}.${level}`, { name, why: t(`studio.why.${fallback.reason}`) });
  }

  // ---- teardown ----------------------------------------------------------

  dispose(): void {
    this.disposed = true;
    this.studio.dispose();
    this.mainMeter?.stop();
    void this.stopStudioRecorder("stopped");
    document.removeEventListener("keydown", this.onKeyDown);
    this.stopLevel?.();
    this.levelMonitor.stop();
    this.call?.setHostView(false);
    this.callCapture.drop();
    this.screen.stop();
    this.events?.close();
    this.clock.stopPeriodic();
    this.offDeviceChange?.();
    void this.call?.leave();
    if (this.storageTimer !== null) window.clearInterval(this.storageTimer);
    if (this.uplinkTimer !== null) window.clearInterval(this.uplinkTimer);
    if (this.progressTimer !== null) window.clearTimeout(this.progressTimer);
    if (this.micWatchTimer !== null) window.clearInterval(this.micWatchTimer);
    if (this.resultsTimer !== null) window.clearTimeout(this.resultsTimer);
    if (this.uploadsTimer !== null) window.clearTimeout(this.uploadsTimer);
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    window.removeEventListener("pagehide", this.onPageHide);
    window.removeEventListener("pageshow", this.onPageShow);
    document.removeEventListener("visibilitychange", this.onVisibility);
    // A room that is closed while it records (the page went to another route) must not go on recording unseen: the recorders finish and
    // stop their tracks once the last chunk is written.
    for (const recorder of this.recorders) void recorder.stop("stopped");
    this.releasePreview();
    this.releaseLock?.();
  }
}

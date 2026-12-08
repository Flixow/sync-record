import type { EndReason, StartReason, StudioTrackInfo, TrackKind } from "../../shared/protocol.js";
import { MuteGrace } from "./mic-recovery.js";
import { BITRATE_BPS } from "./storage-math.js";
import { clientNowMs } from "./clock.js";
import { LocalRecording, newId, type RecordingMeta } from "./opfs.js";

export const TIMESLICE_MS = 1000;
/** A microphone recorder that gets no chunk for this long (ms) has a device that stopped delivering, whatever the track says: the recording ends and is started again. */
export const STALL_MS = 6000;
/** The longest (ms) the stop of a recorder waits for the encoder to say it is done. */
const STOP_WAIT_MS = 5000;

/**
 * Video containers in order of preference. H.264 first: it is the codec browsers have a hardware encoder for (VideoToolbox on a Mac,
 * the GPU on most Windows machines), so a camera and a screen recorded next to the call's own encoders cost little CPU; Chrome
 * records it into Matroska. VP8 where there is no H.264 encoder (a Chromium build without proprietary codecs): far cheaper in
 * software than VP9, which made a 3600x2338 screen one of four software encoders on the machine of a participant whose preview
 * froze (S-1160).
 */
export const VIDEO_MIMES: readonly string[] = ["video/x-matroska;codecs=avc1", "video/webm;codecs=vp8"];
const AUDIO_MIMES: readonly string[] = ["audio/webm;codecs=opus"];

/** First supported container for the kind of track. */
export function pickMime(kind: TrackKind): string | null {
  return (kind === "audio" ? AUDIO_MIMES : VIDEO_MIMES).find((mime) => MediaRecorder.isTypeSupported(mime)) ?? null;
}

export interface RecorderInit {
  kind: TrackKind;
  stream: MediaStream;
  sessionId: string;
  participantId: string;
  /** Latest clock handshake result, taken right before start. */
  clock: { offsetMs: number; rttMs: number };
  clockSamples: RecordingMeta["declareSamples"];
  settings: RecordingMeta["settings"];
  /** What made this recorder start; goes to the manifest. */
  startedBy: StartReason;
  /** The take this recorder belongs to. */
  take?: number;
  /** Studio recordings only (`kind: "studio"`): the studio and seat of the picture. */
  studio?: StudioTrackInfo;
  /**
   * Studio recordings only: called right after the recorder was started, it gives how far into the camera file the first frame of this file lies, ms on the camera's
   * clock (`StudioTrackInfo.cameraOffsetMs`), which goes into the track's declaration. Null: not known, the start time stands.
   */
  cameraOffset?: () => Promise<number | null>;
  /** The audio track went quiet (`mute`) or came back (`unmute`): a step of the evidence in the manifest. */
  onTrackEvent?: (event: "mute" | "unmute", atClientMs: number) => void;
  onEnded: (recorder: TrackRecorder, reason: EndReason) => void;
  onError: (recorder: TrackRecorder, error: unknown, cause: "storage" | "encoder") => void;
}

/**
 * One MediaRecorder for one kind of track (audio, camera or screen), writing
 * every chunk to its own recording in OPFS. A failure of one recorder never
 * touches the others.
 */
export class TrackRecorder {
  readonly kind: TrackKind;
  private recorder: MediaRecorder | null = null;
  private stopping: Promise<void> | null = null;
  private muteGrace: MuteGrace | null = null;
  private stallTimer: number | null = null;
  /** Client clock instant of the last chunk that carried data, before the stop was asked for. */
  private lastDataMs = 0;
  private hiddenAtMs = 0;
  private stopAsked = false;
  recording!: LocalRecording;

  /** The captured stream this recorder writes. The call publishes clones of its tracks, never the tracks themselves. */
  get stream(): MediaStream {
    return this.init.stream;
  }

  private constructor(private readonly init: RecorderInit) {
    this.kind = init.kind;
  }

  static async start(init: RecorderInit): Promise<TrackRecorder> {
    const instance = new TrackRecorder(init);
    await instance.begin();
    return instance;
  }

  private async begin(): Promise<void> {
    const mime = pickMime(this.kind);
    if (!mime) throw new Error(`no supported recording codec for ${this.kind}`);
    const recorder = new MediaRecorder(this.init.stream, {
      mimeType: mime,
      ...(this.kind === "audio"
        ? { audioBitsPerSecond: BITRATE_BPS.audio }
        : { videoBitsPerSecond: BITRATE_BPS[this.kind] }),
    });
    this.recorder = recorder;

    const meta: RecordingMeta = {
      version: 1,
      recordingId: newId(),
      sessionId: this.init.sessionId,
      participantId: this.init.participantId,
      trackId: newId(),
      kind: this.kind,
      mime,
      settings: this.init.settings,
      startedBy: this.init.startedBy,
      ...(this.init.take === undefined ? {} : { take: this.init.take }),
      ...(this.init.studio === undefined ? {} : { studio: this.init.studio }),
      startCallClientMs: 0,
      startClientMs: 0,
      offsetMs: this.init.clock.offsetMs,
      rttMs: this.init.clock.rttMs,
      declareSamples: this.init.clockSamples,
      state: "recording",
      endClientMs: null,
      endReason: null,
      complete: false,
      declared: false,
      clockSamples: [],
      markers: [],
    };

    const started = new Promise<void>((resolve, reject) => {
      // Track start time = the instant of the recorder "start" event on the client clock.
      recorder.onstart = () => {
        meta.startClientMs = clientNowMs();
        this.lastDataMs = meta.startClientMs;
        resolve();
      };
      recorder.onerror = (event) => reject((event as ErrorEvent).error ?? new Error("recorder error"));
    });

    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      if (!this.stopAsked) this.lastDataMs = clientNowMs();
      this.recording.append(event.data).catch((error: unknown) => {
        this.init.onError(this, error, "storage");
        void this.stop("error");
      });
    };

    for (const track of this.init.stream.getTracks()) {
      track.addEventListener("ended", () => void this.stop("trackEnded"));
    }
    if (this.kind === "audio") {
      this.watchMute();
      this.watchStall();
    }

    // The metadata must exist on disk before the first chunk can arrive.
    this.recording = await LocalRecording.create(meta);
    meta.startCallClientMs = clientNowMs();
    recorder.start(TIMESLICE_MS);
    // Asked for right after `start()`, not after the start event: a recorder of a track that has had no frame yet does not report that it started before one
    // comes (the start event of a video recorder follows its first frame), so the frames must be let through first.
    const cameraOffset = meta.studio ? this.init.cameraOffset?.() : undefined;
    await started;
    if (cameraOffset) {
      const cameraOffsetMs = await cameraOffset;
      if (cameraOffsetMs !== null) meta.studio = { ...meta.studio!, cameraOffsetMs };
    }
    recorder.onerror = (event) => {
      this.init.onError(this, (event as ErrorEvent).error ?? new Error("recorder error"), "encoder");
      void this.stop("error");
    };
    await this.recording.saveMeta();
  }

  /** A microphone that the system keeps muted records silence for as long as it lasts: after the grace period the recording ends, and the room opens the microphone again. */
  private watchMute(): void {
    const grace = new MuteGrace({ set: (fn, ms) => window.setTimeout(fn, ms), clear: (handle) => window.clearTimeout(Number(handle)) }, () => void this.stop("trackMuted"));
    this.muteGrace = grace;
    for (const track of this.init.stream.getAudioTracks()) {
      track.addEventListener("mute", () => {
        this.init.onTrackEvent?.("mute", clientNowMs());
        grace.mute();
      });
      track.addEventListener("unmute", () => {
        this.init.onTrackEvent?.("unmute", clientNowMs());
        grace.unmute();
      });
      if (track.muted) grace.mute();
    }
  }

  /** A device can stop delivering without the track ending or muting (the browser fired `ended` 12 s late in a real session): no chunk for `STALL_MS` ends the recording. */
  private readonly onVisibility = (): void => {
    this.hiddenAtMs = clientNowMs();
  };

  private watchStall(): void {
    document.addEventListener("visibilitychange", this.onVisibility);
    this.stallTimer = window.setInterval(() => {
      // A hidden tab has its timers (and so the chunks of the recorder) throttled, down to one wake-up a minute: no chunk there says nothing about the
      // device. The silence counts from the last chunk or from the last time the tab was hidden or shown, whichever is later.
      if (document.visibilityState !== "visible") this.hiddenAtMs = clientNowMs();
      if (this.recorder?.state === "recording" && clientNowMs() - Math.max(this.lastDataMs, this.hiddenAtMs) > STALL_MS) void this.stop("stalled");
    }, TIMESLICE_MS);
  }

  get active(): boolean {
    return this.recorder?.state === "recording";
  }

  /** Stops the recorder, writes the final chunk and marks the recording stopped. Safe to call twice. */
  stop(reason: EndReason): Promise<void> {
    this.stopping ??= this.finish(reason);
    return this.stopping;
  }

  private async finish(reason: EndReason): Promise<void> {
    const stopRequestedMs = clientNowMs();
    this.stopAsked = true;
    this.muteGrace?.cancel();
    if (this.stallTimer !== null) window.clearInterval(this.stallTimer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    const recorder = this.recorder;
    if (recorder && recorder.state !== "inactive") {
      await new Promise<void>((resolve) => {
        recorder.addEventListener("stop", () => resolve(), { once: true });
        recorder.stop(); // fires a last dataavailable, then stop
        window.setTimeout(resolve, STOP_WAIT_MS); // an encoder that is stuck behind a stalled device must not hold the recovery
      });
    }
    for (const track of this.init.stream.getTracks()) track.stop();
    await this.recording.flush().catch(() => undefined);
    const { meta } = this.recording;
    meta.state = "stopped";
    meta.endClientMs = stopRequestedMs;
    // Only when the tab stayed visible since that chunk: in a hidden tab the chunks come late, and a long gap before the stop is no stall.
    if (this.lastDataMs > 0 && this.lastDataMs >= this.hiddenAtMs) meta.lastSampleClientMs = this.lastDataMs;
    meta.endReason = reason;
    await this.recording.saveMeta();
    this.init.onEnded(this, reason);
  }
}

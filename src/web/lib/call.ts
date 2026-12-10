import type { CallTokenResponse } from "../../shared/protocol.js";
import { t } from "../i18n/index.js";
import { ApiError } from "./api.js";
import { clampMicPercent, createMicGainGraph, type MicGainGraph, type MicGraphOptions } from "./call-audio-graph.js";
import { denoiserSupported } from "./call-denoiser.js";
import { browserStorage, clampVolumePercent, effectiveVolume, loadPrefs, savePrefs, volumeKey, type CallAudioPrefs, type PrefsStorage } from "./call-audio-prefs.js";
import type { CallMember } from "./call-model.js";
import { MIC_REPORT_STALE_MS, MIC_REPORT_TOPIC, MicReports, encodeMicReport, parseMicReport, type MicReport, type SourceLevel } from "./mic-report.js";
import { TrackMeters } from "./track-meters.js";
import { normalizeQuality, type CallQuality, type UplinkSample } from "./upload-policy.js";

import type * as LiveKit from "livekit-client";

/** The three things this participant may send into the call. They map to the three recorded kinds of track. */
export type CallSource = "microphone" | "camera" | "screen";
const SOURCES: readonly CallSource[] = ["microphone", "camera", "screen"];

/** The two sources that can be muted without leaving the call (a screen share is unpublished instead). */
type MutableSource = "microphone" | "camera";

export type CallState = "off" | "connecting" | "connected" | "reconnecting";

/** What the room wants sent for one source: a track plus a key that names *what* it is, independent of the track object. */
export interface CallTrackWish {
  /**
   * Stable name of what is wanted (for example `mic:<deviceId>:raw`, `mic:<deviceId>:processed`, `screen:<streamId>`).
   * The call re-publishes only when the key of a source changes. Track ids are not usable for this: they change at every take
   * boundary and every device re-open, and each re-publish is an audible and visible blip for the other participants.
   */
  key: string;
  /** The live track to send. Only a clone of it is ever published. */
  track: MediaStreamTrack;
}

export interface CallDeps {
  /** A fresh call token from the collector. */
  token: () => Promise<CallTokenResponse>;
  /**
   * What the room wants sent for a source. The call only ever publishes a *clone* of the track, so that muting, switching off or
   * leaving the call cannot touch what the recorders write (a clone has its own `enabled` flag and its own lifetime).
   * `null` means "send nothing for this source" (a screen share that ended, a camera that is switched off); `undefined` means the
   * room has no opinion right now (between takes) and the call keeps sending what it sends.
   */
  track: (source: CallSource) => CallTrackWish | null | undefined;
  /** True when the call should be joined muted. Read once, when joining. */
  joinMuted: () => boolean;
  /** Loads the LiveKit client; defaults to a dynamic `import("livekit-client")`, so the bundle is fetched only when someone joins. */
  loadLiveKit?: () => Promise<typeof LiveKit>;
  /** Where the sound settings are kept between sessions; defaults to `localStorage`, null keeps them for this page only. */
  storage?: PrefsStorage | null;
  /** Builds the sound stage for the microphone clone; null means "publish the clone as it is". Defaults to the Web Audio graph. */
  micGraph?: (track: MediaStreamTrack, options: MicGraphOptions) => Promise<MicGainGraph | null>;
  /** Whether this browser can run the noise suppressor at all; defaults to the AudioWorklet and WebAssembly check. */
  denoiserSupported?: () => boolean;
}

interface Published {
  /** Key of the wish the clone was made for. */
  key: string;
  /** The call's own clone of the wished track; stopped when the publication goes away. */
  clone: MediaStreamTrack;
  /** What was handed to LiveKit: the clone, or the output of the gain stage built from it. */
  sent: MediaStreamTrack;
  /** The microphone sound stage (noise suppressor, gain), when there is one. */
  graph: MicGainGraph | null;
  publication: LiveKit.LocalTrackPublication;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "call_disabled") return t("call.err.disabled");
    if (error.code === "session_ended") return t("call.err.ended");
    return t("call.err.generic", { message: error.code });
  }
  return t("call.err.generic", { message: error instanceof Error ? error.message : String(error) });
}

/**
 * What the call sends of a camera: LiveKit's h540 preset (960x540 at 25 fps, 800 kbit/s) as one layer, no simulcast. A session has at
 * most four people and usually two, so one receiver per picture and nobody needs a smaller copy: simulcast cost the sender up to three
 * extra software encodes of the same camera (S-1160). The recording keeps its own 720p capture; only the call's clone is scaled down.
 */
export const CAMERA_ENCODING = { maxBitrate: 800_000, maxFramerate: 25 } as const;
export const CAMERA_CALL_CONSTRAINTS: MediaTrackConstraints = { width: { max: 960 }, height: { max: 540 }, frameRate: { max: 25 } };
/** What the call sends of a screen: LiveKit's h1080fps15 preset. Without it LiveKit picks its `original` preset (7 Mbit/s, 30 fps) for a screen wider than 1920. */
export const SCREEN_ENCODING = { maxBitrate: 2_500_000, maxFramerate: 15 } as const;

/**
 * The conversation of one participant: a LiveKit room per session, joined with a token from the collector. It is deliberately
 * separate from the recording: nothing here starts, stops, delays or changes a recorder, and every failure ends in an error
 * message on the call card and nowhere else. The LiveKit client is loaded only when someone joins.
 *
 * It makes no policy decisions (headphones, echo, which capture to send): the room says what to send through `deps.track`.
 */
export class Call {
  state: CallState = "off";
  members: CallMember[] = [];
  /** Whether the microphone is muted: the state of the published microphone when there is one, else what was asked for. */
  micMuted = false;
  cameraMuted = false;
  /**
   * The microphone turned muted while this participant did nothing to mute it: the host muted them (LiveKit reports a server-side
   * mute as a mute of the local publication). False for the mute applied at joining and for every local toggle; cleared when the
   * microphone is unmuted and when the call ends.
   */
  micMutedByHost = false;
  /**
   * The conversation was joined with the microphone muted because the echo policy asked for it (no safe way to send it unmuted
   * without headphones). False when the participant muted themselves, and from the moment the microphone is unmuted or the call ends.
   */
  micJoinedMuted = false;
  /** LiveKit's connection quality of this participant; `unknown` outside a call. */
  quality: CallQuality = "unknown";
  error: string | null = null;
  /** The browser blocked sound until the user presses something: the card then offers "Turn on sound". */
  audioBlocked = false;

  private lk: typeof LiveKit | null = null;
  private room: LiveKit.Room | null = null;
  private published = new Map<CallSource, Published>();
  /** Wish keys whose publishing failed: not retried until the room names another key for that source. */
  private failed = new Map<CallSource, string>();
  private audioHost: HTMLElement | null = null;
  private queue: Promise<void> = Promise.resolve();
  /** Mute operations run one after another, each applying the state asked for at the moment it runs. */
  private muteChain: Promise<void> = Promise.resolve();
  /** Operations in flight that change a publication's mute state on purpose; while one runs, the publication is not read back as news. */
  private muteBusy: Record<MutableSource, number> = { microphone: 0, camera: 0 };
  /** Bumped at every join and teardown: a join that finds it changed was abandoned (left while connecting). */
  private epoch = 0;
  private leaving = false;
  private listeners = new Set<() => void>();
  private prefs: CallAudioPrefs;
  private readonly storage: PrefsStorage | null;
  /** The volume last handed to each remote participant, so that an unchanged one is not set again at every refresh. */
  private appliedVolume = new WeakMap<object, number>();
  /** The host's view of the guests' microphones: latest report of each guest (only kept while `hostView` is on). */
  private readonly reports = new MicReports();
  private hostView = false;
  private hostViewTimer: ReturnType<typeof setInterval> | null = null;
  private levelListeners = new Set<(identity: string, peakDb: number) => void>();
  private meters: TrackMeters | null = null;
  /** The remote microphone streams by participant identity, so meters can be started when the host view turns on after they arrived. */
  private remoteMics = new Map<string, MediaStream>();
  /** The noise suppressor could not be built on this page (a failed load): the browser's own noise suppression takes over. */
  private denoiserFailed = false;

  constructor(private readonly deps: CallDeps) {
    this.storage = deps.storage === undefined ? browserStorage() : deps.storage;
    this.prefs = loadPrefs(this.storage);
  }

  // ---- sound settings ---------------------------------------------------------

  /** Gain of the microphone that is sent, in percent (100 = unchanged). Kept between sessions. */
  get micGainPercent(): number {
    return this.prefs.micGainPercent;
  }

  /** True while the sent microphone goes through the gain stage; false when none is sent yet or the browser could not build one. */
  get micGainAvailable(): boolean {
    return (this.published.get("microphone")?.graph ?? null) !== null;
  }

  /** Changes the gain of the microphone that is sent, at once and without re-publishing. The recorded microphone is never touched. */
  setMicGain(percent: number): void {
    const value = clampMicPercent(percent);
    if (value === this.prefs.micGainPercent) return;
    this.prefs.micGainPercent = value;
    this.published.get("microphone")?.graph?.setGain(value);
    savePrefs(this.storage, this.prefs);
    this.emit();
  }

  /** The noise suppressor on the sent microphone, as the person set it (on by default). Kept between sessions. */
  get noiseSuppression(): boolean {
    return this.prefs.noiseSuppression;
  }

  /** False where the suppressor cannot run here: no AudioWorklet or WebAssembly, or it failed to load on this page. */
  get noiseSuppressionAvailable(): boolean {
    return !this.denoiserFailed && (this.deps.denoiserSupported ?? denoiserSupported)();
  }

  /**
   * Whether the call's microphone capture should have the browser's own noise suppression on: wherever the suppressor does not run in
   * its place (S-1218: the browser's dulls the voice more for less noise removed, so the two are not stacked). The room opens the capture.
   */
  get browserNoiseSuppression(): boolean {
    return !(this.prefs.noiseSuppression && this.noiseSuppressionAvailable);
  }

  /** Turns the noise suppressor of the sent microphone on or off, at once. The recorded microphone is never touched. */
  setNoiseSuppression(on: boolean): void {
    if (on === this.prefs.noiseSuppression) return;
    this.prefs.noiseSuppression = on;
    this.published.get("microphone")?.graph?.setDenoise(on);
    savePrefs(this.storage, this.prefs);
    this.emit();
  }

  /** The sent microphone after the noise suppressor, before gain and mute (`MicGainGraph.speech`); null while no sound stage runs. */
  get micSpeechTrack(): MediaStreamTrack | null {
    return this.published.get("microphone")?.graph?.speech ?? null;
  }

  /** Everything heard in the conversation, in percent (100 = unchanged, up to 300). */
  get masterVolumePercent(): number {
    return this.prefs.masterVolumePercent;
  }

  setMasterVolume(percent: number): void {
    const value = clampVolumePercent(percent);
    if (value === this.prefs.masterVolumePercent) return;
    this.prefs.masterVolumePercent = value;
    this.volumesChanged();
  }

  /** The volume of one remote participant, by display name, in percent (100 = unchanged, up to 300). */
  participantVolumePercent(name: string): number {
    return this.prefs.volumes[volumeKey(name)] ?? 100;
  }

  setParticipantVolume(name: string, percent: number): void {
    const value = clampVolumePercent(percent);
    if (value === this.participantVolumePercent(name)) return;
    this.prefs.volumes[volumeKey(name)] = value;
    this.volumesChanged();
  }

  private volumesChanged(): void {
    savePrefs(this.storage, this.prefs);
    this.applyVolumes();
    this.emit();
  }

  /** Hands every remote participant the volume the settings give them; only the ones whose value changed. */
  private applyVolumes(): void {
    const room = this.room;
    const lk = this.lk;
    if (!room || !lk) return;
    const { Track } = lk;
    for (const participant of room.remoteParticipants.values()) {
      const volume = effectiveVolume(this.prefs, participant.name || participant.identity);
      if (this.appliedVolume.get(participant) === volume) continue;
      this.appliedVolume.set(participant, volume);
      // The volume of a source is remembered by LiveKit and applied to the track when it arrives, so a person who has not yet sent sound is covered.
      participant.setVolume(volume, Track.Source.Microphone);
      participant.setVolume(volume, Track.Source.ScreenShareAudio);
    }
  }

  // ---- levels (AU4) ------------------------------------------------------------

  /**
   * Turns the host's view of levels on or off: the level of everybody's received sound (about ten times a second, see `onLevel`) and the
   * microphone reports of the guests. Guests never see levels (decision Q7), so they never pay for them.
   */
  setHostView(on: boolean): void {
    if (on === this.hostView) return;
    this.hostView = on;
    if (on) {
      this.meters = new TrackMeters((identity, peakDb) => this.levelListeners.forEach((listener) => listener(identity, peakDb)));
      for (const [identity, stream] of this.remoteMics) this.meters.set(identity, stream);
      // A report that stops coming has to age out on screen without any other event.
      this.hostViewTimer = setInterval(() => this.emit(), MIC_REPORT_STALE_MS / 3);
    } else {
      this.meters?.stop();
      this.meters = null;
      if (this.hostViewTimer !== null) clearInterval(this.hostViewTimer);
      this.hostViewTimer = null;
      this.reports.clear();
    }
    this.emit();
  }

  /** Peak of the sound received from `identity`, dBFS, about ten times a second while the host view is on. */
  onLevel(listener: (identity: string, peakDb: number) => void): () => void {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  }

  /** What the guest's own client reports about their microphone (always "unknown" unless the host view is on). */
  sourceLevel(identity: string, nowMs: number = Date.now()): SourceLevel {
    return this.reports.level(identity, nowMs);
  }

  /** Sends this participant's microphone report to the hosts only. Never throws; a lost report is replaced by the next one. */
  sendMicReport(report: MicReport, hostIdentities: readonly string[]): void {
    const room = this.room;
    if (!room || this.state !== "connected" || hostIdentities.length === 0) return;
    room.localParticipant.publishData(encodeMicReport(report), { reliable: false, topic: MIC_REPORT_TOPIC, destinationIdentities: [...hostIdentities] }).catch(() => undefined);
  }

  /** Calls the listener after every change of anything above; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  get connected(): boolean {
    return this.state === "connected" || this.state === "reconnecting";
  }

  /** True while a camera picture is being sent (or is held back by "camera off"). */
  get hasCamera(): boolean {
    return this.published.has("camera");
  }

  /**
   * How the uplink is doing, read from the WebRTC statistics of what this participant sends: whether the bandwidth estimate holds a
   * video sender back, and the round trip time of the selected connection to the media server. Null outside a call or when nothing is
   * published yet (there is no sender to ask).
   */
  async uplinkSample(): Promise<UplinkSample | null> {
    if (!this.connected) return null;
    const senders = [...this.published.values()].flatMap(({ publication }) => (publication.track?.sender ? [publication.track.sender] : []));
    if (senders.length === 0) return null;
    let bandwidthLimited = false;
    let rttMs: number | null = null;
    for (const sender of senders) {
      const report = await sender.getStats().catch(() => null);
      report?.forEach((stat: { type?: string; kind?: string; qualityLimitationReason?: string; nominated?: boolean; state?: string; currentRoundTripTime?: number }) => {
        if (stat.type === "outbound-rtp" && stat.kind === "video" && stat.qualityLimitationReason === "bandwidth") bandwidthLimited = true;
        if (stat.type === "candidate-pair" && stat.nominated === true && stat.state === "succeeded" && typeof stat.currentRoundTripTime === "number") {
          rttMs = Math.max(rttMs ?? 0, stat.currentRoundTripTime * 1000);
        }
      });
    }
    return { bandwidthLimited, rttMs };
  }

  async join(): Promise<void> {
    if (this.state !== "off") return;
    const epoch = ++this.epoch;
    this.error = null;
    this.leaving = false;
    this.state = "connecting";
    this.quality = "unknown";
    this.micMutedByHost = false;
    this.micJoinedMuted = false;
    this.emit();
    try {
      const load = this.deps.loadLiveKit ?? (() => import("livekit-client"));
      const [lk, credentials] = await Promise.all([load(), this.deps.token()]);
      if (epoch !== this.epoch) return;
      // Web Audio mixing is what lets a participant's volume go above 100 %: an element's own `volume` stops at 1.
      // One layer per picture (no simulcast) at fixed presets: see CAMERA_ENCODING and SCREEN_ENCODING.
      const room = new lk.Room({
        adaptiveStream: true,
        dynacast: true,
        webAudioMix: true,
        publishDefaults: { simulcast: false, videoEncoding: CAMERA_ENCODING, screenShareEncoding: SCREEN_ENCODING },
      });
      this.lk = lk;
      this.room = room;
      this.micMuted = this.deps.joinMuted();
      this.micJoinedMuted = this.micMuted;
      this.cameraMuted = false;
      this.failed.clear();
      this.bind(room, lk);
      await room.connect(credentials.url, credentials.token);
      if (epoch !== this.epoch) return;
      this.state = "connected";
      this.audioBlocked = !room.canPlaybackAudio;
      await room.startAudio().catch(() => undefined);
      this.refresh();
      await this.sync();
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.error = errorText(error);
      await this.teardown();
    }
  }

  async leave(): Promise<void> {
    this.leaving = true;
    await this.teardown();
  }

  /** Called by the room whenever the recording path may have changed its tracks (device switch, take started, screen share on or off). */
  sync(): Promise<void> {
    if (!this.connected || this.room === null) return this.queue;
    this.queue = this.queue.then(() => this.reconcile()).catch(() => undefined);
    return this.queue;
  }

  async toggleMic(): Promise<void> {
    await this.toggle("microphone");
  }

  async toggleCamera(): Promise<void> {
    await this.toggle("camera");
  }

  async enableAudio(): Promise<void> {
    await this.room?.startAudio().catch(() => undefined);
    this.audioBlocked = this.room ? !this.room.canPlaybackAudio : false;
    this.emit();
  }

  /**
   * Flips the wanted state at once (the button answers immediately), then applies it to the publication. Once every pending
   * operation of the source is done, the publication is the truth and the flag follows it (a failed mute shows as unmuted).
   */
  private async toggle(source: MutableSource): Promise<void> {
    if (source === "microphone") {
      this.micMuted = !this.micMuted;
      if (!this.micMuted) this.micMutedByHost = false;
      this.micJoinedMuted = false; // from here on the state is the participant's own choice
    } else {
      this.cameraMuted = !this.cameraMuted;
    }
    this.emit();
    await this.applyWanted(source);
    this.refresh();
  }

  /** Queues applying the wanted mute state to the published track of the source, and resolves when that has happened. */
  private async applyWanted(source: MutableSource): Promise<void> {
    this.muteBusy[source]++;
    const run = this.muteChain.then(() => this.applyMute(source));
    this.muteChain = run;
    try {
      await run;
    } finally {
      this.muteBusy[source]--;
    }
  }

  /** Never rejects: a failed mute ends in the error message, and the publication stays the truth. */
  private async applyMute(source: MutableSource): Promise<void> {
    const publication = this.published.get(source)?.publication;
    if (!publication) return;
    const muted = source === "microphone" ? this.micMuted : this.cameraMuted;
    if (publication.isMuted === muted) return;
    try {
      await (muted ? publication.mute() : publication.unmute());
    } catch (error) {
      this.error = errorText(error);
    }
  }

  // ---- what we send ----------------------------------------------------------

  private livekitSource(source: CallSource): LiveKit.Track.Source {
    const { Track } = this.lk as typeof LiveKit;
    return source === "microphone" ? Track.Source.Microphone : source === "camera" ? Track.Source.Camera : Track.Source.ScreenShare;
  }

  /** Makes the published clones match what the room wants: publish new ones, drop the ones whose wish key changed or went away. */
  private async reconcile(): Promise<void> {
    const room = this.room;
    if (!room || !this.connected) return;
    let changed = false;
    for (const source of SOURCES) {
      const wish = this.deps.track(source);
      if (wish === undefined) continue;
      const key = wish?.key ?? null;
      if (key !== null && this.failed.get(source) === key) continue; // that wish already failed: not hammered until the key changes
      this.failed.delete(source);
      const have = this.published.get(source);
      if (key === (have?.key ?? null)) continue;
      changed = true;
      if (have) {
        this.published.delete(source);
        await room.localParticipant.unpublishTrack(have.sent, true).catch(() => undefined);
        this.release(have);
      }
      if (!wish || this.room !== room) continue;
      await this.publish(room, source, wish);
    }
    if (changed) this.refresh();
  }

  /** Stops what the call made for a publication: the clone and, when there is one, the gain stage built on it. */
  private release(published: Pick<Published, "clone" | "sent" | "graph">): void {
    published.graph?.close();
    published.sent.stop();
    published.clone.stop();
  }

  /**
   * Publishes a clone of the wished track; the microphone goes through the sound stage (noise suppressor, gain) when the browser can
   * build one, else as it is. A suppressor that was asked for and not built marks it failed for this page, so the room reopens the
   * capture with the browser's own noise suppression. A failure ends in the error message and in `failed`; it never throws.
   */
  private async publish(room: LiveKit.Room, source: CallSource, wish: CallTrackWish): Promise<void> {
    const clone = wish.track.clone();
    if (source === "screen") clone.contentHint = "detail";
    // The call's copy of the camera is scaled down by the browser before it reaches the encoder; a track that cannot be (some
    // generated pictures) is sent as it is, LiveKit's bitrate cap still applies.
    if (source === "camera") await clone.applyConstraints?.(CAMERA_CALL_CONSTRAINTS).catch(() => undefined);
    const mutable = source !== "screen";
    // The publication is created unmuted: until the current mute state is applied, it must not be read back as "the host unmuted".
    if (mutable) this.muteBusy[source]++;
    let graph: MicGainGraph | null = null;
    let sent: MediaStreamTrack = clone;
    try {
      if (source === "microphone") {
        // Built wherever it can run, even when turned off, so that turning it on is a switch and never a re-publish.
        const withDenoiser = this.noiseSuppressionAvailable;
        const options = { gainPercent: this.prefs.micGainPercent, withDenoiser, denoise: this.prefs.noiseSuppression };
        graph = await (this.deps.micGraph ?? createMicGainGraph)(clone, options).catch(() => null);
        if (graph) sent = graph.track;
        if (withDenoiser && !graph?.denoiser) {
          this.denoiserFailed = true;
          this.emit();
        }
      }
      if (this.room !== room) {
        this.release({ clone, sent, graph }); // left the call while the gain stage was starting
        return;
      }
      const publication = await room.localParticipant.publishTrack(sent, { source: this.livekitSource(source), name: source });
      if (this.room !== room) {
        this.release({ clone, sent, graph }); // left the call while publishing
        return;
      }
      this.published.set(source, { key: wish.key, clone, sent, graph, publication });
      if (mutable) await this.applyWanted(source);
    } catch (error) {
      this.release({ clone, sent, graph });
      this.failed.set(source, wish.key);
      this.error = errorText(error);
    } finally {
      if (mutable) this.muteBusy[source]--;
    }
  }

  // ---- what we receive -------------------------------------------------------

  private bind(room: LiveKit.Room, lk: typeof LiveKit): void {
    const { RoomEvent, Track } = lk;
    const refresh = (): void => this.refresh();
    room
      .on(RoomEvent.ParticipantConnected, refresh)
      .on(RoomEvent.ParticipantDisconnected, (participant) => {
        this.reports.drop(participant.identity);
        refresh();
      })
      .on(RoomEvent.TrackPublished, refresh)
      .on(RoomEvent.TrackUnpublished, refresh)
      .on(RoomEvent.TrackMuted, refresh)
      .on(RoomEvent.TrackUnmuted, refresh)
      .on(RoomEvent.LocalTrackPublished, refresh)
      .on(RoomEvent.LocalTrackUnpublished, refresh)
      .on(RoomEvent.ActiveSpeakersChanged, refresh)
      .on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (!participant.isLocal) return;
        this.quality = normalizeQuality(String(quality));
        this.emit();
      })
      .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if (track.kind === Track.Kind.Audio) {
          this.attachAudio(track);
          if (publication.source === Track.Source.Microphone) {
            this.remoteMics.set(participant.identity, track.mediaStream ?? new MediaStream([track.mediaStreamTrack]));
            this.meters?.set(participant.identity, this.remoteMics.get(participant.identity) ?? null);
          }
        }
        this.refresh();
      })
      .on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
        if (track.kind === Track.Kind.Audio) {
          for (const element of track.detach()) element.remove();
          if (publication.source === Track.Source.Microphone) {
            this.remoteMics.delete(participant.identity);
            this.meters?.remove(participant.identity);
          }
        }
        this.refresh();
      })
      .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
        // Only the host's view keeps reports, only by LiveKit's identity of the sender and only for this topic.
        if (!this.hostView || topic !== MIC_REPORT_TOPIC || !participant) return;
        const report = parseMicReport(payload);
        if (!report) return;
        this.reports.set(participant.identity, report, Date.now());
        this.emit();
      })
      .on(RoomEvent.Reconnecting, () => {
        this.state = "reconnecting";
        this.emit();
      })
      .on(RoomEvent.Reconnected, () => {
        this.state = "connected";
        this.emit();
        void this.sync();
      })
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        this.audioBlocked = !room.canPlaybackAudio;
        this.emit();
      })
      .on(RoomEvent.Disconnected, (reason) => {
        if (this.leaving || this.room !== room) return;
        this.error = reason === lk.DisconnectReason.DUPLICATE_IDENTITY ? t("call.err.duplicate") : t("call.err.dropped");
        void this.teardown();
      });
  }

  private attachAudio(track: LiveKit.RemoteTrack): void {
    if (!this.audioHost) {
      this.audioHost = document.createElement("div");
      this.audioHost.hidden = true;
      document.body.append(this.audioHost);
    }
    this.audioHost.append(track.attach());
  }

  /**
   * Reads the mute state of the local microphone and camera back from their publications, so a mute that did not start here
   * (the host's, which LiveKit applies to the local publication) shows. Skipped for a source while an operation of ours is in flight.
   */
  private deriveMute(room: LiveKit.Room, lk: typeof LiveKit): void {
    const { Track } = lk;
    const sources: readonly [MutableSource, LiveKit.Track.Source][] = [
      ["microphone", Track.Source.Microphone],
      ["camera", Track.Source.Camera],
    ];
    for (const [source, livekitSource] of sources) {
      if (this.muteBusy[source] > 0) continue;
      const publication = room.localParticipant.getTrackPublication(livekitSource);
      if (!publication) continue;
      const muted = publication.isMuted;
      if (source === "microphone") this.micMutedByHost = muted && (this.micMutedByHost || !this.micMuted);
      if (source === "microphone") {
        this.micMuted = muted;
        if (!muted) this.micJoinedMuted = false;
      } else this.cameraMuted = muted;
    }
  }

  private refresh(): void {
    const room = this.room;
    const lk = this.lk;
    if (!room || !lk) return;
    const { Track } = lk;
    this.deriveMute(room, lk);
    this.applyVolumes();
    const everyone: LiveKit.Participant[] = [room.localParticipant, ...room.remoteParticipants.values()];
    this.members = everyone.map((participant) => {
      const microphone = participant.getTrackPublication(Track.Source.Microphone);
      const camera = participant.getTrackPublication(Track.Source.Camera);
      const screen = participant.getTrackPublication(Track.Source.ScreenShare);
      return {
        identity: participant.identity,
        name: participant.name || participant.identity,
        local: participant.isLocal,
        micOn: microphone !== undefined && !microphone.isMuted,
        speaking: participant.isSpeaking,
        camera: camera && !camera.isMuted && camera.track ? camera.track : null,
        screen: screen?.track ?? null,
      };
    });
    this.emit();
  }

  private async teardown(): Promise<void> {
    const room = this.room;
    this.epoch++;
    this.room = null;
    this.state = "off";
    this.members = [];
    this.quality = "unknown";
    this.micMutedByHost = false;
    this.micJoinedMuted = false;
    for (const published of this.published.values()) this.release(published);
    this.published.clear();
    this.failed.clear();
    this.audioBlocked = false;
    this.remoteMics.clear();
    this.meters?.stop(); // the meters object is reusable: its next stream starts a new context
    this.reports.clear();
    this.audioHost?.remove();
    this.audioHost = null;
    this.emit();
    await room?.disconnect().catch(() => undefined);
  }
}

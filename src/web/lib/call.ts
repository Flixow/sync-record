import type { CallTokenResponse } from "../../shared/protocol.js";
import { t } from "../i18n/index.js";
import { ApiError } from "./api.js";
import type { CallMember } from "./call-model.js";
import { normalizeQuality, type CallQuality } from "./upload-policy.js";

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
}

interface Published {
  /** Key of the wish the clone was made for. */
  key: string;
  clone: MediaStreamTrack;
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

  constructor(private readonly deps: CallDeps) {}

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
      const room = new lk.Room({ adaptiveStream: true, dynacast: true });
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
        await room.localParticipant.unpublishTrack(have.clone, true).catch(() => undefined);
        have.clone.stop();
      }
      if (!wish || this.room !== room) continue;
      await this.publish(room, source, wish);
    }
    if (changed) this.refresh();
  }

  /** Publishes a clone of the wished track. A failure ends in the error message and in `failed`; it never throws. */
  private async publish(room: LiveKit.Room, source: CallSource, wish: CallTrackWish): Promise<void> {
    const clone = wish.track.clone();
    if (source === "screen") clone.contentHint = "detail";
    const mutable = source !== "screen";
    // The publication is created unmuted: until the current mute state is applied, it must not be read back as "the host unmuted".
    if (mutable) this.muteBusy[source]++;
    try {
      const publication = await room.localParticipant.publishTrack(clone, { source: this.livekitSource(source), name: source });
      if (this.room !== room) {
        clone.stop(); // left the call while publishing
        return;
      }
      this.published.set(source, { key: wish.key, clone, publication });
      if (mutable) await this.applyWanted(source);
    } catch (error) {
      clone.stop();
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
      .on(RoomEvent.ParticipantDisconnected, refresh)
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
      .on(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) this.attachAudio(track);
        this.refresh();
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) for (const element of track.detach()) element.remove();
        this.refresh();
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
    for (const { clone } of this.published.values()) clone.stop();
    this.published.clear();
    this.failed.clear();
    this.audioBlocked = false;
    this.audioHost?.remove();
    this.audioHost = null;
    this.emit();
    await room?.disconnect().catch(() => undefined);
  }
}

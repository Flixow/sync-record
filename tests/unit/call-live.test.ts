import { describe, expect, it, vi } from "vitest";
import type * as LiveKit from "livekit-client";
import { Call, type CallDeps, type CallSource, type CallTrackWish } from "../../src/web/lib/call.js";
import type { MicGainGraph, MicGraphOptions } from "../../src/web/lib/call-audio-graph.js";
import type { PrefsStorage } from "../../src/web/lib/call-audio-prefs.js";

// ---- a fake LiveKit client ------------------------------------------------------
// Only what Call uses. It behaves like the real one where it matters here: publishing fires LocalTrackPublished before it
// resolves, mute()/unmute() change the state and fire TrackMuted/TrackUnmuted for the local participant (that is also how the
// real client reports a mute the host asked the server for), unpublishTrack(track, true) stops the track.

type Handler = (...args: unknown[]) => void;

class Emitter {
  private readonly handlers = new Map<string, Handler[]>();
  on(event: string, handler: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }
  fire(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }
}

const RoomEvent = {
  ParticipantConnected: "participantConnected",
  ParticipantDisconnected: "participantDisconnected",
  TrackPublished: "trackPublished",
  TrackUnpublished: "trackUnpublished",
  TrackMuted: "trackMuted",
  TrackUnmuted: "trackUnmuted",
  LocalTrackPublished: "localTrackPublished",
  LocalTrackUnpublished: "localTrackUnpublished",
  ActiveSpeakersChanged: "activeSpeakersChanged",
  ConnectionQualityChanged: "connectionQualityChanged",
  TrackSubscribed: "trackSubscribed",
  TrackUnsubscribed: "trackUnsubscribed",
  Reconnecting: "reconnecting",
  Reconnected: "reconnected",
  AudioPlaybackStatusChanged: "audioPlaybackStatusChanged",
  Disconnected: "disconnected",
};
const Track = {
  Kind: { Audio: "audio", Video: "video" },
  Source: { Microphone: "microphone", Camera: "camera", ScreenShare: "screen_share", ScreenShareAudio: "screen_share_audio" },
};
const DisconnectReason = { CLIENT_INITIATED: 1, DUPLICATE_IDENTITY: 2, SERVER_SHUTDOWN: 3 };

/** A MediaStreamTrack: `clone()` makes an independent track, like the real one. */
class FakeMediaTrack {
  enabled = true;
  readyState: "live" | "ended" = "live";
  contentHint = "";
  readonly clones: FakeMediaTrack[] = [];
  constructor(
    readonly id: string,
    readonly kind: "audio" | "video" = "audio",
  ) {}
  clone(): FakeMediaTrack {
    const clone = new FakeMediaTrack(`${this.id}~${this.clones.length + 1}`, this.kind);
    this.clones.push(clone);
    return clone;
  }
  stop(): void {
    this.readyState = "ended";
  }
}

interface Gate {
  promise: Promise<void>;
  open: () => void;
}
function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Lets pending promise continuations run, without a timer. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

class FakePublication {
  /** When set, mute()/unmute() wait for it before changing anything (the change is "in flight"). */
  hold: Gate | null = null;
  /** When set, mute()/unmute() reject with it. */
  failWith: Error | null = null;
  private muted = false;
  constructor(
    readonly source: string,
    readonly track: FakeMediaTrack,
    private readonly room: FakeRoom,
  ) {}
  get isMuted(): boolean {
    return this.muted;
  }
  async mute(): Promise<this> {
    await this.change(true);
    return this;
  }
  async unmute(): Promise<this> {
    await this.change(false);
    return this;
  }
  private async change(muted: boolean): Promise<void> {
    if (this.failWith) throw this.failWith;
    if (this.hold) await this.hold.promise;
    if (this.muted === muted) return;
    this.muted = muted;
    this.track.enabled = !muted;
    this.room.fire(muted ? RoomEvent.TrackMuted : RoomEvent.TrackUnmuted, this, this.room.localParticipant);
  }
}

class FakeLocalParticipant {
  readonly identity = "p1-alex";
  readonly name = "Alex";
  readonly isLocal = true;
  readonly isSpeaking = false;
  readonly publications = new Map<string, FakePublication>();
  /** Every track handed to publishTrack, in order. */
  readonly published: FakeMediaTrack[] = [];
  /** publish/unpublish in order, by track id. */
  readonly log: string[] = [];
  /** Rejects the next publishTrack for the source. */
  readonly failPublish = new Map<string, Error>();
  /** Makes publishTrack wait. */
  holdPublish: Gate | null = null;
  constructor(private readonly room: FakeRoom) {}

  async publishTrack(track: FakeMediaTrack, options: { source: string }): Promise<FakePublication> {
    this.published.push(track);
    this.log.push(`publish ${track.id}`);
    if (this.holdPublish) await this.holdPublish.promise;
    const failure = this.failPublish.get(options.source);
    if (failure) {
      this.failPublish.delete(options.source);
      throw failure;
    }
    const publication = new FakePublication(options.source, track, this.room);
    this.publications.set(options.source, publication);
    this.room.fire(RoomEvent.LocalTrackPublished, publication, this);
    return publication;
  }

  async unpublishTrack(track: FakeMediaTrack, stopOnUnpublish: boolean): Promise<void> {
    this.log.push(`unpublish ${track.id}`);
    for (const [source, publication] of this.publications) if (publication.track === track) this.publications.delete(source);
    if (stopOnUnpublish) track.stop();
    this.room.fire(RoomEvent.LocalTrackUnpublished, track, this);
  }

  getTrackPublication(source: string): FakePublication | undefined {
    return this.publications.get(source);
  }
}

class FakeRoom extends Emitter {
  canPlaybackAudio = true;
  readonly remoteParticipants = new Map<string, unknown>();
  readonly localParticipant = new FakeLocalParticipant(this);
  disconnects = 0;
  connectError: Error | null = null;
  holdConnect: Gate | null = null;
  constructor(readonly options: { webAudioMix?: boolean }) {
    super();
  }
  async connect(): Promise<void> {
    if (this.holdConnect) await this.holdConnect.promise;
    if (this.connectError) throw this.connectError;
  }
  async disconnect(): Promise<void> {
    this.disconnects++;
    this.fire(RoomEvent.Disconnected, DisconnectReason.CLIENT_INITIATED);
  }
  async startAudio(): Promise<void> {}
}

/** `onRoom` runs when Call creates its room, before it connects: the place to arm failures and holds. */
function fakeLiveKit(onRoom: (room: FakeRoom) => void) {
  const rooms: FakeRoom[] = [];
  class Room extends FakeRoom {
    constructor(options: { webAudioMix?: boolean }) {
      super(options);
      rooms.push(this);
      onRoom(this);
    }
  }
  return { module: { Room, RoomEvent, Track, DisconnectReason } as unknown as typeof LiveKit, rooms };
}

// ---- the harness ----------------------------------------------------------------

type Wishes = Partial<Record<CallSource, CallTrackWish | null>>;

function wish(key: string, track: FakeMediaTrack): CallTrackWish {
  return { key, track: track as unknown as MediaStreamTrack };
}

function first<T>(items: readonly T[], what: string): T {
  const item = items[0];
  if (item === undefined) throw new Error(`no ${what}`);
  return item;
}

function setup(
  initial: Wishes = {},
  options: {
    joinMuted?: boolean;
    onRoom?: (room: FakeRoom) => void;
    micGraph?: CallDeps["micGraph"];
    storage?: PrefsStorage | null;
    denoiserSupported?: boolean;
  } = {},
) {
  const kit = fakeLiveKit(options.onRoom ?? (() => undefined));
  /** What `deps.track` answers: a missing entry is `undefined` ("keep what is sent"), null is "send nothing". */
  const wishes: Wishes = { ...initial };
  const state = { joinMuted: options.joinMuted ?? false, tokenError: null as Error | null, holdLoad: null as Gate | null };
  const call = new Call({
    token: async () => {
      if (state.tokenError) throw state.tokenError;
      return { url: "wss://rtc.example.test", token: "jwt", expiresAtMs: 0, room: "sr-1", identity: "p1-alex", host: false };
    },
    track: (source) => wishes[source],
    joinMuted: () => state.joinMuted,
    storage: options.storage ?? null,
    ...(options.micGraph ? { micGraph: options.micGraph } : {}),
    denoiserSupported: () => options.denoiserSupported ?? false,
    loadLiveKit: async () => {
      if (state.holdLoad) await state.holdLoad.promise;
      return kit.module;
    },
  });
  const room = (): FakeRoom => first(kit.rooms, "room (not joined yet)");
  const local = (): FakeLocalParticipant => room().localParticipant;
  const publication = (source: string): FakePublication => {
    const found = local().getTrackPublication(source);
    if (!found) throw new Error(`no ${source} publication`);
    return found;
  };
  return { call, kit, wishes, state, room, local, publication };
}

const micWish = (key = "mic:dev-a:raw"): CallTrackWish => wish(key, new FakeMediaTrack(`mic-${key}`));

describe("Call: what it sends", () => {
  it("publishes clones of the wished tracks and never touches the originals", async () => {
    const mic = new FakeMediaTrack("mic-1");
    const camera = new FakeMediaTrack("cam-1", "video");
    const screen = new FakeMediaTrack("scr-1", "video");
    const h = setup({ microphone: wish("mic:a:raw", mic), camera: wish("cam:b", camera), screen: wish("screen:s1", screen) });
    await h.call.join();

    expect(h.call.state).toBe("connected");
    expect(h.call.error).toBeNull();
    const clones = [first(mic.clones, "mic clone"), first(camera.clones, "camera clone"), first(screen.clones, "screen clone")];
    expect(h.local().published).toEqual(clones);
    for (const original of [mic, camera, screen]) expect(h.local().published).not.toContain(original);
    expect(first(screen.clones, "screen clone").contentHint).toBe("detail");
    expect(h.call.hasCamera).toBe(true);

    // muting the call mutes the clone; the recorded track keeps recording
    await h.call.toggleMic();
    expect(first(mic.clones, "mic clone").enabled).toBe(false);
    expect(mic.enabled).toBe(true);

    // the source ending does not end what the call sends, and leaving the call does not end the sources
    mic.stop();
    expect(first(mic.clones, "mic clone").readyState).toBe("live");
    await h.call.leave();
    for (const original of [camera, screen]) {
      expect(original.readyState).toBe("live");
      expect(original.enabled).toBe(true);
    }
    for (const clone of clones) expect(clone.readyState).toBe("ended");
  });

  it("does not re-publish while the key stays the same, even when the track object and its id change (take boundary, device re-open)", async () => {
    const h = setup({ microphone: wish("mic:dev-a:raw", new FakeMediaTrack("mic-take-1")) });
    await h.call.join();
    const sent = first(h.local().published, "published track");

    const next = new FakeMediaTrack("mic-take-2");
    h.wishes.microphone = wish("mic:dev-a:raw", next);
    await h.call.sync();
    await h.call.sync();
    expect(h.local().log).toEqual([`publish ${sent.id}`]);
    expect(next.clones).toHaveLength(0);
    expect(sent.readyState).toBe("live");

    // undefined: the room has no opinion now (between takes), the call keeps sending
    delete h.wishes.microphone;
    await h.call.sync();
    expect(h.local().log).toEqual([`publish ${sent.id}`]);
    expect(h.local().getTrackPublication("microphone")).toBeDefined();
  });

  it("a new key replaces the publication: the old clone is unpublished and stopped, then a clone of the new track is published", async () => {
    const h = setup({ microphone: wish("mic:dev-a:raw", new FakeMediaTrack("mic-raw")) });
    await h.call.join();
    const old = first(h.local().published, "published track");

    const processed = new FakeMediaTrack("mic-processed");
    h.wishes.microphone = wish("processed:dev-a:1", processed);
    await h.call.sync();

    const replacement = first(processed.clones, "clone of the new track");
    expect(h.local().log).toEqual([`publish ${old.id}`, `unpublish ${old.id}`, `publish ${replacement.id}`]);
    expect(old.readyState).toBe("ended");
    expect(replacement.readyState).toBe("live");
    expect(h.local().getTrackPublication("microphone")?.track).toBe(replacement);
  });

  it("null unpublishes the source and stops its clone; undefined for another source leaves it alone; a later key publishes again", async () => {
    const camera = new FakeMediaTrack("cam-1", "video");
    const h = setup({ microphone: micWish(), camera: wish("cam:b", camera) });
    await h.call.join();
    const cameraClone = first(camera.clones, "camera clone");
    expect(h.call.hasCamera).toBe(true);

    h.wishes.camera = null;
    delete h.wishes.microphone;
    await h.call.sync();
    expect(h.local().getTrackPublication("camera")).toBeUndefined();
    expect(cameraClone.readyState).toBe("ended");
    expect(h.call.hasCamera).toBe(false);
    expect(h.local().getTrackPublication("microphone")).toBeDefined();

    h.wishes.camera = wish("cam:b", new FakeMediaTrack("cam-2", "video"));
    await h.call.sync();
    expect(h.call.hasCamera).toBe(true);
    expect(h.local().getTrackPublication("camera")).toBeDefined();
  });

  it("a publish failure ends in the error message, not an exception; the same key is not retried, a new key is", async () => {
    const mic = new FakeMediaTrack("mic-1");
    const h = setup(
      { microphone: wish("mic:a:raw", mic), camera: wish("cam:b", new FakeMediaTrack("cam-1", "video")) },
      { onRoom: (room) => room.localParticipant.failPublish.set("microphone", new Error("publish refused")) },
    );
    await expect(h.call.join()).resolves.toBeUndefined();

    expect(h.call.state).toBe("connected");
    expect(h.call.error).toContain("publish refused");
    expect(first(mic.clones, "mic clone").readyState).toBe("ended"); // the clone of the failed publish is not left running
    expect(h.local().getTrackPublication("microphone")).toBeUndefined();
    expect(h.local().getTrackPublication("camera")).toBeDefined(); // one source failing does not stop the others

    const attempts = h.local().published.length;
    await h.call.sync();
    await h.call.sync();
    expect(h.local().published).toHaveLength(attempts); // the same key is not hammered

    h.wishes.microphone = wish("mic:a:processed", new FakeMediaTrack("mic-2"));
    await h.call.sync();
    expect(h.local().published).toHaveLength(attempts + 1);
    expect(h.local().getTrackPublication("microphone")).toBeDefined();
  });

  it("a failed key that comes back after the source was released is a new request and is tried again, once", async () => {
    const h = setup({ microphone: wish("mic:a:raw", new FakeMediaTrack("mic-1")) }, { onRoom: (room) => room.localParticipant.failPublish.set("microphone", new Error("refused")) });
    await h.call.join();
    expect(h.local().getTrackPublication("microphone")).toBeUndefined();
    const attempts = h.local().published.length;

    h.wishes.microphone = null;
    await h.call.sync();
    h.wishes.microphone = wish("mic:a:raw", new FakeMediaTrack("mic-2"));
    await h.call.sync();
    expect(h.local().published).toHaveLength(attempts + 1);
    expect(h.local().getTrackPublication("microphone")).toBeDefined();
  });

  it("a call that was left while a publish was pending does not keep the clone", async () => {
    const hold = gate();
    const mic = new FakeMediaTrack("mic-1");
    const h = setup({ microphone: wish("mic:a:raw", mic) }, { onRoom: (room) => (room.localParticipant.holdPublish = hold) });
    const joining = h.call.join();
    await settle();
    expect(h.local().published).toHaveLength(1);

    await h.call.leave();
    hold.open();
    await joining;
    expect(first(mic.clones, "mic clone").readyState).toBe("ended");
    expect(h.call.state).toBe("off");
    expect(h.call.hasCamera).toBe(false);
    expect(h.call.error).toBeNull();
  });
});

describe("Call: mute", () => {
  it("joinMuted publishes the microphone muted, without calling that a mute by the host, and is read at joining only", async () => {
    const mic = new FakeMediaTrack("mic-1");
    const h = setup({ microphone: wish("mic:a:raw", mic) }, { joinMuted: true });
    await h.call.join();

    expect(h.publication("microphone").isMuted).toBe(true);
    expect(h.call.micMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(false);
    expect(h.call.members.map((member) => member.micOn)).toEqual([false]);
    expect(first(mic.clones, "mic clone").enabled).toBe(false);
    expect(mic.enabled).toBe(true);

    // a new key re-applies the current state; the dependency is not asked again
    h.state.joinMuted = false;
    h.wishes.microphone = wish("processed:a:1", new FakeMediaTrack("mic-2"));
    await h.call.sync();
    expect(h.publication("microphone").isMuted).toBe(true);
    expect(h.call.micMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(false);
  });

  it("re-applies a mute the participant chose when the source is re-published under a new key", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    await h.call.toggleMic();
    expect(h.publication("microphone").isMuted).toBe(true);

    h.wishes.microphone = micWish("mic:dev-a:processed");
    await h.call.sync();
    expect(h.publication("microphone").isMuted).toBe(true);
    expect(h.call.micMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(false);
  });

  it("a mute chosen before the microphone is published is applied when it is, and a publication without it does not undo it", async () => {
    const h = setup({});
    await h.call.join();
    await h.call.toggleMic();
    expect(h.call.micMuted).toBe(true);
    h.room().fire(RoomEvent.ParticipantConnected, {});
    expect(h.call.micMuted).toBe(true);

    h.wishes.microphone = micWish();
    await h.call.sync();
    expect(h.publication("microphone").isMuted).toBe(true);
    expect(h.call.micMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(false);
  });

  it("a mute the host asked the server for (TrackMuted of the local publication, no toggle) shows as muted by the host; unmuting clears it", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    const seen = vi.fn();
    h.call.subscribe(seen);
    expect(h.call.micMuted).toBe(false);
    expect(h.call.micMutedByHost).toBe(false);

    await h.publication("microphone").mute();
    expect(h.call.micMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(true);
    expect(h.call.members.map((member) => member.micOn)).toEqual([false]);
    expect(seen).toHaveBeenCalled();

    await h.publication("microphone").unmute();
    expect(h.call.micMuted).toBe(false);
    expect(h.call.micMutedByHost).toBe(false);
    expect(h.call.members.map((member) => member.micOn)).toEqual([true]);
  });

  it("a mute by the host survives a re-publish, and the participant unmuting themselves clears it", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    await h.publication("microphone").mute();

    h.wishes.microphone = micWish("processed:dev-a:1");
    await h.call.sync();
    expect(h.publication("microphone").isMuted).toBe(true);
    expect(h.call.micMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(true);

    await h.call.toggleMic();
    expect(h.publication("microphone").isMuted).toBe(false);
    expect(h.call.micMuted).toBe(false);
    expect(h.call.micMutedByHost).toBe(false);
  });

  it("unmuting after a mute by the host answers at once and is not undone by a refresh while it is in flight", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    await h.publication("microphone").mute(); // the host
    expect([h.call.micMuted, h.call.micMutedByHost]).toEqual([true, true]);
    const hold = gate();
    h.publication("microphone").hold = hold;

    const toggling = h.call.toggleMic();
    expect([h.call.micMuted, h.call.micMutedByHost]).toEqual([false, false]);
    await settle();
    h.room().fire(RoomEvent.ParticipantConnected, {}); // the publication still says muted: that is our own unmute, not news
    expect([h.call.micMuted, h.call.micMutedByHost]).toEqual([false, false]);

    hold.open();
    await toggling;
    expect([h.call.micMuted, h.call.micMutedByHost, h.publication("microphone").isMuted]).toEqual([false, false, false]);
  });

  it("the participant's own toggles never set micMutedByHost, in either direction", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    await h.call.toggleMic();
    expect([h.call.micMuted, h.call.micMutedByHost, h.publication("microphone").isMuted]).toEqual([true, false, true]);
    await h.call.toggleMic();
    expect([h.call.micMuted, h.call.micMutedByHost, h.publication("microphone").isMuted]).toEqual([false, false, false]);
  });

  it("a toggle that races with a refresh keeps its state until the publication has changed, and is never taken for the host", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    const hold = gate();
    h.publication("microphone").hold = hold;

    const toggling = h.call.toggleMic();
    expect(h.call.micMuted).toBe(true); // the button answers at once
    await settle();
    expect(h.publication("microphone").isMuted).toBe(false); // the mute is still in flight
    h.room().fire(RoomEvent.ParticipantConnected, {}); // some other refresh meanwhile
    expect(h.call.micMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(false);

    hold.open();
    await toggling;
    expect([h.call.micMuted, h.call.micMutedByHost, h.publication("microphone").isMuted]).toEqual([true, false, true]);
  });

  it("quick toggles end in one consistent state, the same one in the call and in the publication", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    await Promise.all([h.call.toggleMic(), h.call.toggleMic(), h.call.toggleMic()]); // unmuted -> muted
    expect(h.call.micMuted).toBe(true);
    expect(h.publication("microphone").isMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(false);
    await Promise.all([h.call.toggleMic(), h.call.toggleMic()]); // muted -> unmuted -> muted
    expect(h.call.micMuted).toBe(true);
    expect(h.publication("microphone").isMuted).toBe(true);
    await h.call.toggleMic();
    expect(h.call.micMuted).toBe(false);
    expect(h.publication("microphone").isMuted).toBe(false);
    expect(h.call.micMutedByHost).toBe(false);
  });

  it("a mute that fails shows the truth (still unmuted) and the error, and does not throw", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    h.publication("microphone").failWith = new Error("mute refused");
    await expect(h.call.toggleMic()).resolves.toBeUndefined();
    expect(h.call.error).toContain("mute refused");
    expect(h.call.micMuted).toBe(false);
    expect(h.call.micMutedByHost).toBe(false);
  });

  it("the camera follows its publication too: a toggle and a mute from outside both show, and neither is a mute by the host", async () => {
    const camera = new FakeMediaTrack("cam-1", "video");
    const h = setup({ camera: wish("cam:b", camera) });
    await h.call.join();
    expect(h.call.hasCamera).toBe(true);

    await h.call.toggleCamera();
    expect(h.call.cameraMuted).toBe(true);
    expect(first(camera.clones, "camera clone").enabled).toBe(false);
    expect(camera.enabled).toBe(true);
    await h.publication("camera").unmute();
    expect(h.call.cameraMuted).toBe(false);
    await h.publication("camera").mute();
    expect(h.call.cameraMuted).toBe(true);
    expect(h.call.micMutedByHost).toBe(false);
  });
});

describe("Call: connection quality", () => {
  it("follows the local participant's quality events, ignores other people's, maps unknown values, and is unknown outside a call", async () => {
    const h = setup({ microphone: micWish() });
    expect(h.call.quality).toBe("unknown");
    await h.call.join();
    expect(h.call.quality).toBe("unknown");
    const seen = vi.fn();
    h.call.subscribe(seen);

    h.room().fire(RoomEvent.ConnectionQualityChanged, "excellent", h.local());
    expect(h.call.quality).toBe("excellent");
    expect(seen).toHaveBeenCalled();

    h.room().fire(RoomEvent.ConnectionQualityChanged, "lost", { isLocal: false });
    expect(h.call.quality).toBe("excellent");

    h.room().fire(RoomEvent.ConnectionQualityChanged, "poor", h.local());
    expect(h.call.quality).toBe("poor");
    h.room().fire(RoomEvent.ConnectionQualityChanged, "lost", h.local());
    expect(h.call.quality).toBe("lost");
    h.room().fire(RoomEvent.ConnectionQualityChanged, "something-new", h.local());
    expect(h.call.quality).toBe("unknown");

    h.room().fire(RoomEvent.ConnectionQualityChanged, "good", h.local());
    expect(h.call.quality).toBe("good");
    await h.call.leave();
    expect(h.call.quality).toBe("unknown");
  });
});

describe("Call: joining and leaving", () => {
  it("leave() stops every clone, disconnects, resets what the card shows, and the call can be joined again", async () => {
    const mic = new FakeMediaTrack("mic-1");
    const camera = new FakeMediaTrack("cam-1", "video");
    const h = setup({ microphone: wish("mic:a:raw", mic), camera: wish("cam:b", camera) });
    await h.call.join();
    h.room().fire(RoomEvent.ConnectionQualityChanged, "good", h.local());
    await h.publication("microphone").mute(); // muted by the host
    expect(h.call.micMutedByHost).toBe(true);
    expect(h.call.members).toHaveLength(1);

    await h.call.leave();
    expect(h.call.state).toBe("off");
    expect(h.call.connected).toBe(false);
    expect(h.call.members).toEqual([]);
    expect(h.call.quality).toBe("unknown");
    expect(h.call.micMutedByHost).toBe(false);
    expect(h.call.hasCamera).toBe(false);
    expect(h.call.error).toBeNull(); // the client-initiated Disconnected event is not an error
    expect(h.room().disconnects).toBe(1);
    expect(first(mic.clones, "mic clone").readyState).toBe("ended");
    expect(first(camera.clones, "camera clone").readyState).toBe("ended");
    expect([mic.readyState, camera.readyState]).toEqual(["live", "live"]);

    await h.call.join();
    expect(h.kit.rooms).toHaveLength(2);
    expect(h.call.state).toBe("connected");
    expect(h.call.micMutedByHost).toBe(false);
    expect(h.kit.rooms[1]?.localParticipant.published).toHaveLength(2);
  });

  it.each([
    ["the connection then completes", null],
    ["the connection then fails because it was cut off", new Error("Client initiated disconnect")],
  ] as const)("leaving while still connecting ends in 'off' without an error, even when %s", async (_name, connectError) => {
    const hold = gate();
    const h = setup(
      { microphone: micWish() },
      {
        onRoom: (room) => {
          room.holdConnect = hold;
          room.connectError = connectError;
        },
      },
    );
    const joining = h.call.join();
    await settle();
    expect(h.call.state).toBe("connecting");

    await h.call.leave();
    hold.open();
    await joining;
    expect(h.call.state).toBe("off");
    expect(h.call.error).toBeNull();
    expect(h.local().published).toHaveLength(0);
    expect(h.room().disconnects).toBe(1);
  });

  it("leaving while the LiveKit client is still loading never creates a room", async () => {
    const h = setup({ microphone: micWish() });
    const hold = gate();
    h.state.holdLoad = hold;
    const joining = h.call.join();
    await settle();
    expect(h.call.state).toBe("connecting");

    await h.call.leave();
    hold.open();
    await joining;
    expect(h.call.state).toBe("off");
    expect(h.call.error).toBeNull();
    expect(h.kit.rooms).toHaveLength(0);
  });

  it("a failing token or connection ends in an error message and 'off', without an exception, and can be tried again", async () => {
    const h = setup({ microphone: micWish() });
    h.state.tokenError = new Error("token refused");
    await expect(h.call.join()).resolves.toBeUndefined();
    expect(h.call.state).toBe("off");
    expect(h.call.error).toContain("token refused");

    h.state.tokenError = null;
    await h.call.join();
    expect(h.call.state).toBe("connected");
    expect(h.call.error).toBeNull();
    await h.call.leave();

    const broken = setup({ microphone: micWish() }, { onRoom: (room) => (room.connectError = new Error("no route to host")) });
    await expect(broken.call.join()).resolves.toBeUndefined();
    expect(broken.call.state).toBe("off");
    expect(broken.call.error).toContain("no route to host");
    expect(broken.room().disconnects).toBe(1);
  });

  it("a connection the server closed ends the call with a message, stops the clones, and says something else for a second tab", async () => {
    const mic = new FakeMediaTrack("mic-1");
    const dropped = setup({ microphone: wish("mic:a:raw", mic) });
    await dropped.call.join();
    dropped.room().fire(RoomEvent.Disconnected, DisconnectReason.SERVER_SHUTDOWN);
    await settle();
    expect(dropped.call.state).toBe("off");
    expect(dropped.call.error).not.toBeNull();
    expect(first(mic.clones, "mic clone").readyState).toBe("ended");
    expect(mic.readyState).toBe("live");

    const duplicate = setup({ microphone: micWish() });
    await duplicate.call.join();
    duplicate.room().fire(RoomEvent.Disconnected, DisconnectReason.DUPLICATE_IDENTITY);
    await settle();
    expect(duplicate.call.state).toBe("off");
    expect(duplicate.call.error).not.toBeNull();
    expect(duplicate.call.error).not.toBe(dropped.call.error);
  });

  it("a reconnect keeps the call open and re-syncs what is sent", async () => {
    const h = setup({ microphone: micWish() });
    await h.call.join();
    h.room().fire(RoomEvent.Reconnecting);
    expect(h.call.state).toBe("reconnecting");
    expect(h.call.connected).toBe(true);

    h.wishes.microphone = micWish("mic:dev-b:raw");
    h.room().fire(RoomEvent.Reconnected);
    await settle();
    expect(h.call.state).toBe("connected");
    expect(h.local().published).toHaveLength(2);
  });
});

// ---- sound settings --------------------------------------------------------------

/** A gain stage that records what was done to it. Its output track is a track of its own, like the real graph's destination. */
function fakeGraph(denoiser = false) {
  const graph = {
    track: new FakeMediaTrack("graph-out"),
    speech: new FakeMediaTrack("graph-speech"),
    denoiser,
    setGain: vi.fn(),
    setDenoise: vi.fn(),
    close: vi.fn(() => graph.track.stop()),
  };
  return graph as typeof graph & MicGainGraph;
}

function memoryStorage(initial: Record<string, string> = {}): PrefsStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return { data, getItem: (key) => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
}

class FakeRemote {
  readonly isLocal = false;
  readonly isSpeaking = false;
  readonly setVolume = vi.fn();
  constructor(
    readonly identity: string,
    readonly name: string,
  ) {}
  getTrackPublication(): undefined {
    return undefined;
  }
}

describe("Call: the microphone gain stage", () => {
  it("publishes the output of the gain stage built on the clone, and the recorded track is not part of it", async () => {
    const graph = fakeGraph();
    const mic = new FakeMediaTrack("mic-1");
    const requested: { track: unknown; options: unknown }[] = [];
    const h = setup({ microphone: wish("mic:a:raw", mic) }, {
      micGraph: async (track, options) => {
        requested.push({ track, options });
        return graph;
      },
    });
    await h.call.join();

    const clone = first(mic.clones, "mic clone");
    expect(requested).toEqual([{ track: clone, options: { gainPercent: 100, withDenoiser: false, denoise: true } }]);
    expect(h.local().published).toEqual([graph.track]);
    expect(h.call.micGainAvailable).toBe(true);
    expect(mic.readyState).toBe("live");
    expect(mic.enabled).toBe(true);

    // muting the call mutes what is sent
    await h.call.toggleMic();
    expect(graph.track.enabled).toBe(false);
    expect(mic.enabled).toBe(true);
  });

  it("changes the gain at once, without publishing again, and keeps the value between sessions", async () => {
    const graph = fakeGraph();
    const storage = memoryStorage();
    const h = setup({ microphone: micWish() }, { micGraph: async () => graph, storage });
    await h.call.join();
    const events = vi.fn();
    h.call.subscribe(events);

    h.call.setMicGain(250);
    expect(graph.setGain).toHaveBeenCalledWith(250);
    expect(h.call.micGainPercent).toBe(250);
    expect(events).toHaveBeenCalledTimes(1);
    expect(h.local().log).toHaveLength(1); // nothing was un- or re-published

    h.call.setMicGain(250); // unchanged: nothing happens
    expect(graph.setGain).toHaveBeenCalledTimes(1);
    h.call.setMicGain(99_999); // out of range: held at the top of the range
    expect(h.call.micGainPercent).toBe(1000);

    // a new call object of the same person starts from what was saved, and builds its stage with it
    const next = setup({ microphone: micWish() }, { storage, micGraph: vi.fn(async () => graph) });
    expect(next.call.micGainPercent).toBe(1000);
  });

  it("builds the stage with the saved gain, so a quiet microphone is lifted from the first word", async () => {
    const requested: number[] = [];
    const storage = memoryStorage({ "syncrecord.callAudio.v1": JSON.stringify({ micGainPercent: 400, micGainProcessed: true }) });
    const h = setup({ microphone: micWish() }, { storage, micGraph: async (_track, options) => (requested.push(options.gainPercent), fakeGraph()) });
    await h.call.join();
    expect(requested).toEqual([400]);
  });

  it("publishes the clone as it is when no stage can be built, and says the control is not available", async () => {
    const mic = new FakeMediaTrack("mic-1");
    const h = setup({ microphone: wish("mic:a:raw", mic) }, { micGraph: async () => null });
    await h.call.join();
    expect(h.local().published).toEqual([first(mic.clones, "mic clone")]);
    expect(h.call.micGainAvailable).toBe(false);
    expect(h.call.error).toBeNull();
    h.call.setMicGain(300); // remembered, nothing to apply it to
    expect(h.call.micGainPercent).toBe(300);
  });

  it("a stage that fails to build is the same as none: the clone is sent", async () => {
    const mic = new FakeMediaTrack("mic-1");
    const h = setup({ microphone: wish("mic:a:raw", mic) }, {
      micGraph: async () => {
        throw new Error("no audio context");
      },
    });
    await h.call.join();
    expect(h.local().published).toEqual([first(mic.clones, "mic clone")]);
    expect(h.call.error).toBeNull();
  });

  it("a new key builds a new stage and closes the old one with its clone; leaving closes the last", async () => {
    const graphs: ReturnType<typeof fakeGraph>[] = [];
    const mics = [new FakeMediaTrack("mic-a"), new FakeMediaTrack("mic-b")];
    const h = setup({ microphone: wish("mic:a:raw", first(mics, "mic")) }, {
      micGraph: async () => {
        const graph = fakeGraph();
        graphs.push(graph);
        return graph;
      },
    });
    await h.call.join();
    const [firstGraph] = graphs;
    h.wishes.microphone = wish("mic:b:raw", mics[1] as FakeMediaTrack);
    await h.call.sync();
    expect(graphs).toHaveLength(2);
    expect(firstGraph?.close).toHaveBeenCalledTimes(1);
    expect(first(mics, "mic").clones[0]?.readyState).toBe("ended");
    expect(graphs[1]?.close).not.toHaveBeenCalled();

    await h.call.leave();
    expect(graphs[1]?.close).toHaveBeenCalledTimes(1);
    expect(mics[1]?.clones[0]?.readyState).toBe("ended");
    expect(mics[1]?.readyState).toBe("live");
  });

  it("leaving while the stage is still starting closes it and publishes nothing", async () => {
    const start = gate();
    const graph = fakeGraph();
    const mic = new FakeMediaTrack("mic-1");
    const h = setup({ microphone: wish("mic:a:raw", mic) }, {
      micGraph: async () => {
        await start.promise;
        return graph;
      },
    });
    const joined = h.call.join();
    await settle();
    await h.call.leave();
    start.open();
    await joined;
    await settle();
    expect(h.local().published).toEqual([]);
    expect(graph.close).toHaveBeenCalledTimes(1);
    expect(first(mic.clones, "mic clone").readyState).toBe("ended");
  });
});

describe("Call: the noise suppressor", () => {
  it("builds the stage with the suppressor and asks the room for a capture without the browser's own noise suppression", async () => {
    const requested: MicGraphOptions[] = [];
    const graph = fakeGraph(true);
    const h = setup({ microphone: micWish() }, { denoiserSupported: true, micGraph: async (_track, options) => (requested.push(options), graph) });
    expect(h.call.browserNoiseSuppression).toBe(false);
    await h.call.join();
    expect(requested).toEqual([{ gainPercent: 100, withDenoiser: true, denoise: true }]);
    expect(h.call.noiseSuppression).toBe(true);
    expect(h.call.noiseSuppressionAvailable).toBe(true);
    expect(h.call.micSpeechTrack, "the level monitor reads the cleaned microphone").toBe(graph.speech);
    expect(h.call.browserNoiseSuppression).toBe(false);
  });

  it("turning it off switches it out at once, gives the browser's back to the capture, and is kept between sessions", async () => {
    const graph = fakeGraph(true);
    const storage = memoryStorage();
    const h = setup({ microphone: micWish() }, { storage, denoiserSupported: true, micGraph: async () => graph });
    await h.call.join();
    const events = vi.fn();
    h.call.subscribe(events);
    h.call.setNoiseSuppression(false);
    expect(graph.setDenoise).toHaveBeenCalledWith(false);
    expect(h.call.browserNoiseSuppression).toBe(true);
    expect(events).toHaveBeenCalledTimes(1);
    expect(h.local().log).toHaveLength(1); // nothing was un- or re-published by the call itself
    h.call.setNoiseSuppression(false);
    expect(graph.setDenoise).toHaveBeenCalledTimes(1);
    expect(setup({}, { storage, denoiserSupported: true }).call.noiseSuppression).toBe(false);
  });

  it("a suppressor that does not build is unavailable for the page: the browser's noise suppression comes back and later stages skip it", async () => {
    const requested: MicGraphOptions[] = [];
    const mics = [new FakeMediaTrack("mic-a"), new FakeMediaTrack("mic-b")];
    const h = setup({ microphone: wish("mic:a:processed", first(mics, "mic")) }, {
      denoiserSupported: true,
      micGraph: async (_track, options) => (requested.push(options), fakeGraph(false)),
    });
    const events = vi.fn();
    h.call.subscribe(events);
    await h.call.join();
    expect(h.call.noiseSuppressionAvailable).toBe(false);
    expect(h.call.browserNoiseSuppression).toBe(true);
    expect(events).toHaveBeenCalled();
    h.wishes.microphone = wish("mic:a:processed-ns", mics[1] as FakeMediaTrack);
    await h.call.sync();
    expect(requested.map((options) => options.withDenoiser)).toEqual([true, false]);
  });

  it("where the browser cannot run it, the capture keeps the browser's noise suppression and no suppressor is asked for", async () => {
    const requested: MicGraphOptions[] = [];
    const h = setup({ microphone: micWish() }, { micGraph: async (_track, options) => (requested.push(options), fakeGraph()) });
    await h.call.join();
    expect(h.call.noiseSuppressionAvailable).toBe(false);
    expect(h.call.browserNoiseSuppression).toBe(true);
    expect(requested[0]?.withDenoiser).toBe(false);
  });
});

describe("Call: volume of what is heard", () => {
  const joinWith = async (storage: PrefsStorage | null = null) => {
    const h = setup({}, { storage });
    await h.call.join();
    const bea = new FakeRemote("p2-bea", "Bea");
    const cy = new FakeRemote("p3-cy", "Cy");
    h.room().remoteParticipants.set(bea.identity, bea);
    h.room().remoteParticipants.set(cy.identity, cy);
    h.room().fire(RoomEvent.ParticipantConnected, bea);
    return { h, bea, cy };
  };

  it("mixes the conversation in Web Audio, which is what allows more than 100 %", async () => {
    const { h } = await joinWith();
    expect(h.room().options.webAudioMix).toBe(true);
  });

  it("gives every remote participant the product of the master and their own volume, for voice and for shared screen sound", async () => {
    const { h, bea, cy } = await joinWith();
    expect(bea.setVolume).toHaveBeenCalledWith(1, "microphone");
    expect(bea.setVolume).toHaveBeenCalledWith(1, "screen_share_audio");

    h.call.setParticipantVolume("Bea", 250);
    h.call.setMasterVolume(80);
    h.call.setParticipantVolume("cy", 50); // names are matched without regard to case
    expect(bea.setVolume).toHaveBeenLastCalledWith(2, "screen_share_audio"); // 2.5 * 0.8
    expect(cy.setVolume).toHaveBeenCalledWith(0.4, "microphone");
    expect(h.call.participantVolumePercent("BEA")).toBe(250);
    expect(h.call.masterVolumePercent).toBe(80);
  });

  it("does not set an unchanged volume again at every refresh, and covers a person who joins later and one who returns", async () => {
    const { h, bea } = await joinWith();
    const calls = bea.setVolume.mock.calls.length;
    h.room().fire(RoomEvent.ActiveSpeakersChanged);
    h.room().fire(RoomEvent.TrackMuted, undefined, bea);
    expect(bea.setVolume.mock.calls).toHaveLength(calls);

    h.call.setParticipantVolume("Dan", 150); // set before Dan is there
    const dan = new FakeRemote("p4-dan", "Dan");
    h.room().remoteParticipants.set(dan.identity, dan);
    h.room().fire(RoomEvent.ParticipantConnected, dan);
    expect(dan.setVolume).toHaveBeenCalledWith(1.5, "microphone");

    // Bea leaves and comes back as a new participant object: it gets the volume too
    h.room().remoteParticipants.delete(bea.identity);
    const again = new FakeRemote("p2-bea", "Bea");
    h.room().remoteParticipants.set(again.identity, again);
    h.room().fire(RoomEvent.ParticipantConnected, again);
    expect(again.setVolume).toHaveBeenCalledWith(1, "microphone");
  });

  it("keeps the volumes between sessions, per name, and clamps them to 0..300 %", async () => {
    const storage = memoryStorage();
    const { h } = await joinWith(storage);
    h.call.setParticipantVolume("Bea", 9000);
    h.call.setMasterVolume(-5);
    expect(h.call.participantVolumePercent("Bea")).toBe(300);
    expect(h.call.masterVolumePercent).toBe(0);
    const next = setup({}, { storage });
    expect(next.call.participantVolumePercent("Bea")).toBe(300);
    expect(next.call.masterVolumePercent).toBe(0);
  });
});

describe("Call: the uplink as the upload budget reads it", () => {
  type Stat = { type: string; kind?: string; qualityLimitationReason?: string; nominated?: boolean; state?: string; currentRoundTripTime?: number };
  /** Gives a published clone a sender whose statistics are `stats` (LiveKit's LocalTrack carries its RTCRtpSender). */
  const giveSender = (track: FakeMediaTrack, stats: Stat[]): void => {
    Object.assign(track, { sender: { getStats: async () => new Map(stats.map((stat, index) => [String(index), stat])) } });
  };

  it("reports a video sender held back by bandwidth and the round trip of the selected candidate pair; other limits and pairs do not count", async () => {
    const h = setup({ microphone: wish("mic:a:raw", new FakeMediaTrack("mic-1")), camera: wish("cam:b", new FakeMediaTrack("cam-1", "video")) });
    expect(await h.call.uplinkSample()).toBeNull(); // not in a call
    await h.call.join();
    giveSender(h.publication("microphone").track, [{ type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: 0.08 }]);
    giveSender(h.publication("camera").track, [
      { type: "outbound-rtp", kind: "video", qualityLimitationReason: "cpu" },
      { type: "candidate-pair", nominated: false, state: "succeeded", currentRoundTripTime: 2 }, // a pair that is not in use
      { type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: 0.12 },
    ]);
    expect(await h.call.uplinkSample()).toEqual({ bandwidthLimited: false, rttMs: 120 });

    giveSender(h.publication("camera").track, [{ type: "outbound-rtp", kind: "video", qualityLimitationReason: "bandwidth" }]);
    expect(await h.call.uplinkSample()).toEqual({ bandwidthLimited: true, rttMs: 80 });
  });
});

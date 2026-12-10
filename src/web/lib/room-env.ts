// Everything the room needs from the browser that cannot run in a unit test (media devices, recorders, OPFS, WebAudio, the event
// stream, LiveKit). The room takes it as one object; `browserEnv()` is the real one, tests pass fakes.

import { NOT_RECORDING_RULE, type NotRecordingRule } from "./not-recording.js";
import type { EndReason, TrackKind } from "../../shared/protocol.js";
import { playBeep, unlockAudio } from "./audio.js";
import { clientNowMs } from "./clock.js";
import {
  listDevices,
  onDeviceChange,
  openCamera,
  openMic,
  openProcessedMic,
  openScreen,
  streamSettings,
  watchLevel,
  type DeviceLists,
} from "./devices.js";
import { webAudioPeakSource, type PeakSource } from "./level-monitor.js";
import { LocalRecording } from "./opfs.js";
import { TrackRecorder, pickMime, type RecorderInit } from "./recorder.js";
import { supportedForCall, supportedForRecording } from "./support.js";
import { StudioPipeline, type StudioEngineFactory } from "./studio-pipeline.js";

import type * as LiveKit from "livekit-client";

/** The part of a recorder the room uses (the real one is `TrackRecorder`). */
export interface RecorderLike {
  readonly kind: TrackKind;
  readonly stream: MediaStream;
  readonly recording: LocalRecording;
  readonly active: boolean;
  stop(reason: EndReason): Promise<void>;
}

/** The part of `EventSource` the room uses. */
export interface EventStreamLike {
  onmessage: ((message: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onopen: (() => void) | null;
  close(): void;
}

export interface RoomEnv {
  /** The client clock in ms (see clock.ts); the level policy runs on it. */
  now: () => number;
  /** Waits `ms` (the pauses between attempts to bring a lost microphone back). */
  sleep: (ms: number) => Promise<void>;
  /** Missing browser features that block the local recording / the conversation (see support.ts). */
  recordingMissing: () => string[];
  callMissing: () => string[];
  /** Opens the event stream of the session. */
  openEvents: (url: string) => EventStreamLike;
  listDevices: () => Promise<DeviceLists>;
  onDeviceChange: (listener: () => void) => () => void;
  openMic: (deviceId?: string) => Promise<MediaStream>;
  openProcessedMic: (deviceId?: string, noiseSuppression?: boolean) => Promise<MediaStream>;
  openCamera: (deviceId?: string) => Promise<MediaStream>;
  openScreen: () => Promise<MediaStream>;
  /** The browser can share a screen at all (phones cannot). */
  canShareScreen: () => boolean;
  streamSettings: (stream: MediaStream) => Record<string, number | string | boolean | null>;
  pickMime: (kind: TrackKind) => string | null;
  startRecorder: (init: RecorderInit) => Promise<RecorderLike>;
  listRecordings: (sessionId: string) => Promise<LocalRecording[]>;
  /** Frees the browser storage of what the collector holds whole, in every session on this device but `exceptSession` (`LocalRecording.releaseUploaded`); absent = nothing to free (tests). */
  releaseUploaded?: (exceptSession: string) => Promise<number>;
  /** Live input level 0..1 for the setup meter; returns a stop function. */
  watchLevel: (stream: MediaStream, onLevel: (level: number) => void) => () => void;
  /** Peak level source for the mic warning: the recorded mic, plus the call's echo-cancelled capture of it when the call has one. */
  peakSource: (stream: MediaStream, speechTrack: MediaStreamTrack | null) => PeakSource;
  unlockAudio: () => Promise<void>;
  playBeep: typeof playBeep;
  /** Loads the LiveKit client; absent = the real `livekit-client`. */
  loadLiveKit?: () => Promise<typeof LiveKit>;
  /** Makes the studio pipeline (cut-out and picture); absent, or null from it, means this browser cannot run the studio. */
  createStudio?: StudioEngineFactory;
  /** The speech rule of the "nothing is being recorded" banner; absent = `NOT_RECORDING_RULE`. A test shortens the minute. */
  notRecordingRule?: NotRecordingRule;
}

export function browserEnv(): RoomEnv {
  return {
    now: clientNowMs,
    sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    recordingMissing: supportedForRecording,
    callMissing: supportedForCall,
    openEvents: (url) => new EventSource(url) as unknown as EventStreamLike,
    listDevices,
    onDeviceChange,
    openMic,
    openProcessedMic,
    openCamera,
    openScreen,
    canShareScreen: () => typeof navigator.mediaDevices?.getDisplayMedia === "function",
    streamSettings,
    pickMime,
    startRecorder: (init) => TrackRecorder.start(init),
    listRecordings: (sessionId) => LocalRecording.list(sessionId),
    releaseUploaded: (exceptSession) => LocalRecording.releaseUploaded(Date.now(), exceptSession),
    watchLevel,
    peakSource: (stream, speechTrack) => webAudioPeakSource(stream, speechTrack),
    unlockAudio,
    playBeep,
    createStudio: (events) => StudioPipeline.create(events),
    notRecordingRule: notRecordingRuleOverride(),
  };
}

/** The e2e suite shortens the rule with `localStorage["syncrecord.notRecordingRule"]` (a JSON object of the numbers it changes); a real person never has that key. */
function notRecordingRuleOverride(): NotRecordingRule | undefined {
  try {
    const raw = localStorage.getItem("syncrecord.notRecordingRule");
    return raw ? { ...NOT_RECORDING_RULE, ...(JSON.parse(raw) as Partial<NotRecordingRule>) } : undefined;
  } catch {
    return undefined;
  }
}

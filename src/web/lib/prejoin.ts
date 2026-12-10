// The pre-join screen of somebody who opened an invite link: name, camera and microphone check, one button. It has no session yet, so
// it keeps its own small copy of the device state; what the person chose is handed to the `Room` that takes over after the join.

import type { HeadphonesAnswer } from "./call-capture.js";
import type { DeviceLists } from "./devices.js";
import { followGuess, guessHeadphones, type HeadphoneGuess } from "./headphones.js";
import type { RoomEnv } from "./room-env.js";
import { StudioController } from "./studio-controller.js";
import { decideCaptureMode } from "./support.js";
import type { StudioId } from "../../shared/protocol.js";

export type DevicePermission = "unknown" | "granted" | "denied";

/** What the pre-join screen reads and drives; the room implements the same surface for the lobby, so one view serves both. */
export interface DeviceSource {
  permission: DevicePermission;
  devices: DeviceLists;
  micId: string;
  camId: string;
  wantCamera: boolean;
  deviceError: string | null;
  /** The camera picture to show, or null. */
  previewCamera: MediaStream | null;
  headphones: HeadphonesAnswer;
  /** True while the answer comes from the device-name guess, not from the person. */
  headphonesAuto: boolean;
  guess: { guess: HeadphoneGuess; matched: string | null };
  requestPermissions(): Promise<void>;
  selectMic(deviceId: string): Promise<void>;
  selectCamera(deviceId: string): Promise<void>;
  setWantCamera(value: boolean): Promise<void>;
  setHeadphones(value: HeadphonesAnswer): void;
  /** Subscribes to the microphone level (0..1, many times a second); returns the unsubscribe function. */
  onLevel(listener: (level: number) => void): () => void;
}

/** What the person chose before joining; the room opens the same devices and starts from the same answer. */
export interface PrejoinChoice {
  micId: string;
  camId: string;
  wantCamera: boolean;
  headphones: HeadphonesAnswer;
}

export class Prejoin implements DeviceSource {
  permission: DevicePermission = "unknown";
  devices: DeviceLists = { mics: [], cameras: [], outputs: [] };
  micId = "";
  camId = "";
  wantCamera = true;
  deviceError: string | null = null;
  previewCamera: MediaStream | null = null;
  headphones: HeadphonesAnswer = "unset";
  headphonesAuto = false;
  guess: { guess: HeadphoneGuess; matched: string | null } = { guess: "unknown", matched: null };
  /** False in a browser that has no media devices at all: nothing to check, and the room says why it cannot be used. */
  readonly hasDevices: boolean;

  private micStream: MediaStream | null = null;
  private camStream: MediaStream | null = null;
  private stopLevel: (() => void) | null = null;
  private offDeviceChange: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<(level: number) => void>();
  private disposed = false;
  private readonly processedMic: boolean;
  private readonly studio: StudioController;
  private studioChoice: { studio: StudioId | null; seat: number } = { studio: null, seat: 0 };
  private studioStream: MediaStream | null = null;

  constructor(private readonly env: RoomEnv) {
    const mode = decideCaptureMode(env.recordingMissing(), env.callMissing());
    this.hasDevices = mode !== null;
    // A device that is not recorded has no master audio to protect, as in the room.
    this.processedMic = mode === "callOnly";
    this.studio = new StudioController({ factory: env.createStudio, now: () => Date.now(), onChange: () => this.notify() });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onLevel(listener: (level: number) => void): () => void {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  }

  private notify(): void {
    if (this.disposed) return;
    this.syncStudio();
    for (const listener of this.listeners) listener();
  }

  /** The session's studio and the seat this person would get: the preview then shows the studio picture, as the others will see it. */
  setStudio(studio: StudioId | null, seat: number): void {
    this.studioChoice = { studio, seat };
    this.notify();
  }

  private syncStudio(): void {
    const camera = this.wantCamera ? (this.camStream?.getVideoTracks()[0] ?? null) : null;
    this.studio.update({ studio: this.studioChoice.studio, seat: this.studioChoice.seat, camera, recording: false });
    const wish = this.studio.callWish();
    if (wish) {
      if (this.studioStream?.getVideoTracks()[0] !== wish.track) this.studioStream = new MediaStream([wish.track]);
      this.previewCamera = this.studioStream;
    } else if (this.studioStream) {
      if (this.previewCamera === this.studioStream) this.previewCamera = this.camStream;
      this.studioStream = null;
    }
  }

  /** The person may join: the microphone is open, or this browser has no devices to open (the room then explains). */
  get canJoin(): boolean {
    return !this.hasDevices || (this.permission === "granted" && this.micStream !== null);
  }

  /** Lists the devices and asks the browser for the microphone and camera: the prompt comes on landing, so the preview is there when the person has typed their name. */
  async init(): Promise<void> {
    if (!this.hasDevices) return this.notify();
    this.offDeviceChange = this.env.onDeviceChange(() => void this.refreshDevices());
    await this.refreshDevices();
    await this.requestPermissions();
  }

  private async refreshDevices(): Promise<void> {
    try {
      this.devices = await this.env.listDevices();
    } catch {
      return;
    }
    this.guess = guessHeadphones([...this.devices.mics, ...this.devices.outputs].map((d) => ({ kind: d.kind, label: d.label })));
    const next = followGuess({ headphones: this.headphones, auto: this.headphonesAuto }, this.guess.guess);
    this.headphones = next.headphones;
    this.headphonesAuto = next.auto;
    if (!this.devices.mics.some((d) => d.deviceId === this.micId)) this.micId = "";
    if (!this.devices.cameras.some((d) => d.deviceId === this.camId)) this.camId = "";
    this.notify();
  }

  async requestPermissions(): Promise<void> {
    this.deviceError = null;
    try {
      await this.openMic();
      if (this.wantCamera) await this.openCamera().catch(() => undefined);
      this.permission = "granted";
    } catch (error) {
      const name = (error as DOMException).name;
      if (name === "NotAllowedError" || name === "SecurityError") this.permission = "denied";
      else this.deviceError = error instanceof Error ? error.message : String(error);
    }
    await this.refreshDevices();
  }

  private async openMic(): Promise<void> {
    this.stopLevel?.();
    this.micStream?.getTracks().forEach((track) => track.stop());
    const stream = await (this.processedMic ? this.env.openProcessedMic(this.micId || undefined) : this.env.openMic(this.micId || undefined));
    if (this.disposed) {
      // The person joined or left the screen while the browser opened the device: it must not stay open behind the next page.
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    // Two opens in flight (a device switch during the first open): the one that arrives second replaces, and ends, the first.
    this.stopLevel?.();
    if (this.micStream && this.micStream !== stream) this.micStream.getTracks().forEach((track) => track.stop());
    this.micStream = stream;
    this.micId = stream.getAudioTracks()[0]?.getSettings().deviceId ?? this.micId;
    this.stopLevel = this.env.watchLevel(stream, (level) => this.levelListeners.forEach((listener) => listener(level)));
  }

  private async openCamera(): Promise<void> {
    this.camStream?.getTracks().forEach((track) => track.stop());
    const stream = await this.env.openCamera(this.camId || undefined);
    if (this.disposed) {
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
    this.deviceError = null;
    try {
      await this.openMic();
    } catch (error) {
      this.deviceError = error instanceof Error ? error.message : String(error);
    }
    this.notify();
  }

  async selectCamera(deviceId: string): Promise<void> {
    this.camId = deviceId;
    this.deviceError = null;
    try {
      await this.openCamera();
    } catch (error) {
      this.deviceError = error instanceof Error ? error.message : String(error);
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
      await this.openCamera().catch(() => undefined);
    }
    this.notify();
  }

  setHeadphones(value: HeadphonesAnswer): void {
    this.headphones = value;
    this.headphonesAuto = false;
    this.notify();
  }

  /** What the room starts from; the devices are released here, the room opens them again (the browser keeps its permission). */
  takeChoice(): PrejoinChoice {
    const choice = { micId: this.micId, camId: this.camId, wantCamera: this.wantCamera, headphones: this.headphones };
    this.dispose();
    return choice;
  }

  /** Releases the devices; the screen is gone or the person joined. */
  dispose(): void {
    this.disposed = true;
    this.studio.dispose();
    this.stopLevel?.();
    this.stopLevel = null;
    this.offDeviceChange?.();
    this.offDeviceChange = null;
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micStream = null;
    this.camStream?.getTracks().forEach((track) => track.stop());
    this.camStream = null;
    this.previewCamera = null;
  }
}

const handedOff = new Map<string, PrejoinChoice>();

/** The pre-join screen joined session `sid` with this choice; the room page that opens next takes it. */
export function handOffChoice(sid: string, choice: PrejoinChoice): void {
  handedOff.set(sid, choice);
}

/** The choice handed over for `sid`, once; null for a page that was reloaded or opened with stored credentials. */
export function takeHandedOffChoice(sid: string): PrejoinChoice | null {
  const choice = handedOff.get(sid) ?? null;
  handedOff.delete(sid);
  return choice;
}

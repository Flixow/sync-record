/** The microphone the conversation sends, and how it relates to the recorded one (ADR 0001, D9). Nothing here touches a recorder. */

/** `recorded`: this participant records locally; `callOnly`: the device cannot record, the call is all there is. */
export type MicMode = "recorded" | "callOnly";

/** The answer about headphones: `unset` until the person (or the device-name guess) says, `no` when they said they wear none. */
export type HeadphonesAnswer = "unset" | "yes" | "no";

/**
 * Which track the call sends: a separate capture with the browser's echo cancellation, noise suppression and auto gain on, or, only as a
 * fallback, a clone of the raw recorded microphone.
 */
export type MicRoute = "raw-clone" | "processed";

export interface MicPlan {
  route: MicRoute;
  /** Join the call with the microphone muted. */
  joinMuted: boolean;
  /** Something the participant should be told; the room owns the wording. */
  notice: null | "useHeadphones";
}

/** True when the browser reports echo cancellation, noise suppression or auto gain as on for a capture. */
export function isProcessed(settings: MediaTrackSettings): boolean {
  return settings.echoCancellation === true || settings.noiseSuppression === true || settings.autoGainControl === true;
}

/**
 * What the call sends for the microphone (ADR 0001, D9 as amended by S-1218).
 * - The processed capture, with or without headphones: echo cancellation, noise suppression and auto gain, what every call service applies
 *   to a microphone. The recorded microphone stays raw for post-production; sent as it is, the call carried that microphone's hiss and its
 *   low level unprocessed (S-1218), so headphones no longer route the call to the raw clone.
 * - A call-only participant has no recording to protect: the processed capture, not muted.
 * - When the recorded track itself turned out processed, the browser shared the processing between the two captures of one device: the
 *   separate capture is pointless and the call falls back to the clone. With headphones it is sent unmuted (nothing from the speakers
 *   reaches the microphone); without, it joins muted and the participant is told to use headphones.
 *   `recordedProcessed` is null until the settings of the recorded track are known; that is treated as "not processed".
 */
export function planMic(input: { mode: MicMode; headphones: HeadphonesAnswer; recordedProcessed: boolean | null }): MicPlan {
  if (input.mode === "callOnly" || input.recordedProcessed !== true) return { route: "processed", joinMuted: false, notice: null };
  if (input.headphones === "yes") return { route: "raw-clone", joinMuted: false, notice: null };
  return { route: "raw-clone", joinMuted: true, notice: "useHeadphones" };
}

export interface CallCaptureDeps {
  /**
   * Opens a microphone capture with echo cancellation and auto gain on, and the browser's noise suppression as asked; `undefined` is
   * the default device.
   */
  open: (deviceId: string | undefined, noiseSuppression: boolean) => Promise<MediaStream>;
  /** Called whenever `track` or `failed` changes (also by `drop`, and by a replacing `want`). */
  onChange: () => void;
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/**
 * The separate, processed microphone capture the call sends when the recorded microphone must stay raw. It is opened lazily and
 * only for the device asked for, and never touches the recorded capture. `want` and `drop` are synchronous and the answers
 * arrive through `onChange`; a capture that arrives after it was dropped or replaced is stopped, never used.
 * After a failure or an ended capture, `want` for the same device does nothing: `drop` first to try again.
 */
export class CallCapture {
  private wanted: { deviceId: string | undefined; noiseSuppression: boolean } | null = null;
  /** Bumped by every want and drop; an answer from `open` for an older value is stale. */
  private generation = 0;
  private opened = 0;
  private stream: MediaStream | null = null;
  private current: MediaStreamTrack | null = null;
  private currentKey: string | null = null;
  private failure: unknown = null;
  private readonly onEnded = (): void => {
    this.release();
    this.deps.onChange();
  };

  constructor(private readonly deps: CallCaptureDeps) {}

  /** The live processed capture; null while none is open (not asked for, still opening, failed, ended). */
  get track(): MediaStreamTrack | null {
    return this.current;
  }

  /** `processed:<deviceId>:<n>`: stable while the same capture lives and different for every capture (a new device, a re-open). */
  get key(): string | null {
    return this.currentKey;
  }

  /** What the browser actually applied to the live capture. */
  get settings(): MediaTrackSettings | null {
    return this.current?.getSettings() ?? null;
  }

  /** Why the last open failed; null when it did not. */
  get failed(): unknown {
    return this.failure;
  }

  /**
   * Asks for a processed capture of the device, with or without the browser's noise suppression (off while the call's own suppressor
   * runs). The same again is a no-op; another device or the other noise suppression replaces the capture.
   */
  want(deviceId: string | undefined, noiseSuppression = true): void {
    if (this.wanted !== null && this.wanted.deviceId === deviceId && this.wanted.noiseSuppression === noiseSuppression) return;
    const hadState = this.current !== null || this.failure !== null;
    this.release();
    this.failure = null;
    this.wanted = { deviceId, noiseSuppression };
    const generation = ++this.generation;
    const n = ++this.opened;
    if (hadState) this.deps.onChange();
    void this.start(deviceId, noiseSuppression, generation, n);
  }

  /** Stops the capture and forgets what was asked for. */
  drop(): void {
    const hadState = this.current !== null || this.failure !== null;
    this.generation++;
    this.wanted = null;
    this.release();
    this.failure = null;
    if (hadState) this.deps.onChange();
  }

  private async start(deviceId: string | undefined, noiseSuppression: boolean, generation: number, n: number): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await this.deps.open(deviceId, noiseSuppression);
    } catch (error) {
      if (generation !== this.generation) return;
      this.failure = error;
      this.deps.onChange();
      return;
    }
    if (generation !== this.generation) {
      stopStream(stream);
      return;
    }
    const track = stream.getAudioTracks()[0];
    if (!track) {
      stopStream(stream);
      this.failure = new Error("The capture has no audio track");
      this.deps.onChange();
      return;
    }
    this.stream = stream;
    this.current = track;
    this.currentKey = `processed:${deviceId ?? "default"}:${n}`;
    track.addEventListener("ended", this.onEnded);
    this.deps.onChange();
  }

  /** Stops and forgets the open capture, if any. */
  private release(): void {
    this.current?.removeEventListener("ended", this.onEnded);
    if (this.stream) stopStream(this.stream);
    this.stream = null;
    this.current = null;
    this.currentKey = null;
  }
}

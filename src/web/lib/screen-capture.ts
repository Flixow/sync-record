// The screen of one participant (ADR 0001, D8): one capture, owned by the room, independent of takes. The call publishes a clone of
// its track; while a take runs a screen recorder is fed from another clone, so the recorder ending (end of a take) never touches
// the share, and ending the share (the browser's "Stop sharing" bar included) ends the recorder segment.

export interface ScreenCaptureDeps {
  /** Opens the browser's picker; needs a user gesture. Rejects when the user cancels. */
  open: () => Promise<MediaStream>;
  /** Called after every change of `stream` or `busy`. */
  onChange: () => void;
  /** Called when the capture ended by itself (the user pressed the browser's "Stop sharing"), after `stream` became null. */
  onEndedByBrowser: () => void;
}

export class ScreenCapture {
  private current: MediaStream | null = null;
  private opening = false;
  private streamSeq = 0;
  private keyValue: string | null = null;

  constructor(private readonly deps: ScreenCaptureDeps) {}

  /** The captured stream while a share runs. */
  get stream(): MediaStream | null {
    return this.current;
  }

  /** True while the picker is open. */
  get busy(): boolean {
    return this.opening;
  }

  get sharing(): boolean {
    return this.current !== null;
  }

  /** The live video track of the share (what the call clones), or null. */
  get track(): MediaStreamTrack | null {
    const track = this.current?.getVideoTracks()[0];
    return track?.readyState === "live" ? track : null;
  }

  /** Stable while the same share lives; the call re-publishes only when it changes. */
  get key(): string | null {
    return this.current ? this.keyValue : null;
  }

  /**
   * Opens the picker. Resolves with the new stream, or null when the user cancelled or a share already runs.
   * `accept` may veto the stream after the picker closed (the page decided in the meantime that it is not needed or cannot be used).
   */
  async start(accept: (stream: MediaStream) => boolean = () => true): Promise<{ stream: MediaStream | null; denied: boolean }> {
    if (this.current || this.opening) return { stream: null, denied: false };
    this.opening = true;
    this.deps.onChange();
    let stream: MediaStream;
    try {
      stream = await this.deps.open();
    } catch {
      this.opening = false;
      this.deps.onChange();
      return { stream: null, denied: true };
    }
    this.opening = false;
    if (!accept(stream)) {
      stream.getTracks().forEach((track) => track.stop());
      this.deps.onChange();
      return { stream: null, denied: false };
    }
    this.current = stream;
    this.streamSeq += 1;
    this.keyValue = `screen:${this.streamSeq}`;
    for (const track of stream.getVideoTracks()) {
      track.addEventListener("ended", () => {
        if (this.current !== stream) return;
        this.current = null;
        this.deps.onChange();
        this.deps.onEndedByBrowser();
      });
    }
    this.deps.onChange();
    return { stream, denied: false };
  }

  /** A stream of clones of the share's video track for a recorder: the recorder stops its clones, the share goes on. */
  recordingStream(): MediaStream | null {
    const tracks = this.current?.getVideoTracks().filter((track) => track.readyState === "live") ?? [];
    return tracks.length > 0 ? new MediaStream(tracks.map((track) => track.clone())) : null;
  }

  /** Ends the share. */
  stop(): void {
    const stream = this.current;
    if (!stream) return;
    this.current = null;
    stream.getTracks().forEach((track) => track.stop());
    this.deps.onChange();
  }
}

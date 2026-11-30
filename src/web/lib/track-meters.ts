/**
 * Peak meters over the audio of the participants as it arrives (AU4, "what I hear"). One AudioContext and one timer serve every
 * stream: an AnalyserNode per stream that is never connected to the output, read about ten times a second. Browser only; the
 * numbers go to a callback and nothing is stored. The sound itself is played by the call's own audio elements, untouched.
 */
export class TrackMeters {
  private context: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly inputs = new Map<string, { source: MediaStreamAudioSourceNode; analyser: AnalyserNode; stream: MediaStream }>();
  private buffer: Float32Array<ArrayBuffer> | null = null;

  constructor(
    private readonly onPeak: (id: string, peakDb: number) => void,
    private readonly intervalMs = 100,
  ) {}

  /** Starts (or replaces) the meter of `id` over `stream`; null stops it. */
  set(id: string, stream: MediaStream | null): void {
    const current = this.inputs.get(id);
    if (current && current.stream === stream) return;
    if (current) this.remove(id);
    if (!stream || stream.getAudioTracks().length === 0) return;
    try {
      const context = (this.context ??= new AudioContext());
      const analyser = context.createAnalyser();
      // About one interval of samples, so a short click between two reads is not missed.
      let size = 256;
      while (size < (context.sampleRate * this.intervalMs) / 1000 && size < 32768) size *= 2;
      analyser.fftSize = size;
      const source = context.createMediaStreamSource(stream);
      source.connect(analyser);
      this.inputs.set(id, { source, analyser, stream });
      void context.resume().catch(() => undefined);
      this.timer ??= setInterval(() => this.read(), this.intervalMs);
    } catch {
      // no Web Audio, or too many contexts: the tile simply has no meter
    }
  }

  remove(id: string): void {
    const input = this.inputs.get(id);
    if (!input) return;
    input.source.disconnect();
    this.inputs.delete(id);
    if (this.inputs.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Stops every meter and releases the context. */
  stop(): void {
    for (const id of [...this.inputs.keys()]) this.remove(id);
    const context = this.context;
    this.context = null;
    this.buffer = null;
    void context?.close().catch(() => undefined);
  }

  private read(): void {
    for (const [id, input] of this.inputs) {
      if (this.buffer === null || this.buffer.length !== input.analyser.fftSize) this.buffer = new Float32Array(input.analyser.fftSize);
      input.analyser.getFloatTimeDomainData(this.buffer);
      let peak = 0;
      for (const value of this.buffer) peak = Math.max(peak, Math.abs(value));
      this.onPeak(id, peak > 0 ? 20 * Math.log10(peak) : Number.NEGATIVE_INFINITY);
    }
  }
}

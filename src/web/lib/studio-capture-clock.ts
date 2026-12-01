// When a camera frame was captured, on the client clock (`clientNowMs`), from the frame's own timestamp.
//
// The studio recording is made of studio frames that carry the timestamp of the camera frame they were cut from. A recorder writes the first frame it
// gets at time 0 of its file, so the content of a studio file starts at the capture of its first frame, which is one pipeline delay (queue, model,
// drawing: 100 to 150 ms) before the recorder's "start" event. That is the instant to give the file as its start (ADR 0001, D18, "Sync").
//
// A frame timestamp is on the camera's own clock, so it is tied to the client clock by the frames that were handed over with the least delay:
// `arrival - timestamp` is smallest for the frame that waited least in the queues, and for it the capture instant is its arrival. The tie is the
// minimum over the last `WINDOW_MS`, so a slow drift between the two clocks follows along, and a frame that waited (the worker was busy) is
// placed by its timestamp, not by when it got read.

export const WINDOW_MS = 5000;
/** How many of the latest frames are kept to find the first frame after an instant, and to read the camera's frame interval. */
const LOG_FRAMES = 120;

export class CaptureClock {
  /** The frames of the window that are the lowest `arrival - timestamp` of every later one (a monotonic queue): its first entry is the minimum of the window. */
  private readonly lows: { arrivedMs: number; skewMs: number }[] = [];
  /** The latest frames, oldest first: when each reached the worker and its own timestamp. */
  private readonly log: { arrivedMs: number; timestampUs: number }[] = [];

  /** A frame with `timestampUs` (the frame's own timestamp, microseconds) reached the worker at `arrivedMs` (client clock). */
  observe(timestampUs: number, arrivedMs: number): void {
    const skewMs = arrivedMs - timestampUs / 1000;
    this.log.push({ arrivedMs, timestampUs });
    if (this.log.length > LOG_FRAMES) this.log.shift();
    while (this.lows.length > 0 && this.lows[this.lows.length - 1]!.skewMs >= skewMs) this.lows.pop();
    this.lows.push({ arrivedMs, skewMs });
    while (this.lows.length > 0 && arrivedMs - this.lows[0]!.arrivedMs > WINDOW_MS) this.lows.shift();
  }

  /** The client-clock instant at which the frame with this timestamp was captured, or null before any frame was seen. */
  captureMs(timestampUs: number): number | null {
    const low = this.lows[0];
    return low === undefined ? null : timestampUs / 1000 + low.skewMs;
  }

  /** The camera's frame interval, ms: the median gap between the timestamps of the latest frames (33.3 before there are two). */
  intervalMs(): number {
    const gaps: number[] = [];
    for (let i = 1; i < this.log.length; i += 1) gaps.push((this.log[i]!.timestampUs - this.log[i - 1]!.timestampUs) / 1000);
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)] ?? 1000 / 30;
  }

  /** True when the latest frames reach past `atMs` by more than a frame interval and a half: enough to tell which frame came first after it. */
  reaches(atMs: number): boolean {
    const last = this.log[this.log.length - 1];
    return last !== undefined && (this.captureMs(last.timestampUs) ?? -Infinity) >= atMs + this.intervalMs() * 1.5;
  }

  /**
   * The timestamp of the first frame that a recorder called at `atMs` (client clock) was given: the first one captured at or after that instant, by the capture
   * instant `captureMs` gives (a frame that waited in the worker's queue reached the worker late, but not the recorder). When the worker did not get that
   * frame (a busy worker lets the camera's queue drop frames), it is placed on the camera's frame grid after the last frame captured before `atMs`. Null when
   * there is no frame logged before `atMs`, or the last one is more than a second older.
   */
  firstFrameAtOrAfter(atMs: number): number | null {
    const interval = this.intervalMs();
    let before = -1;
    for (let i = 0; i < this.log.length; i += 1) if ((this.captureMs(this.log[i]!.timestampUs) ?? Infinity) < atMs) before = i;
    const last = this.log[before];
    if (last === undefined) return null;
    const lastCapture = this.captureMs(last.timestampUs)!;
    if (atMs - lastCapture > 1000) return null;
    const next = this.log[before + 1];
    if (next !== undefined && (next.timestampUs - last.timestampUs) / 1000 <= interval * 1.5) return next.timestampUs;
    return last.timestampUs + Math.max(1, Math.ceil((atMs - lastCapture) / interval)) * interval * 1000;
  }

  /** The reading of the camera's own clock (microseconds, as frame timestamps are) at the client instant `atMs`, or null before any frame was seen. */
  timestampAt(atMs: number): number | null {
    const low = this.lows[0];
    return low === undefined ? null : (atMs - low.skewMs) * 1000;
  }

  /** Forget everything: the source changed (another camera, a restarted track), so its timestamps are on another clock. */
  reset(): void {
    this.lows.length = 0;
    this.log.length = 0;
  }
}

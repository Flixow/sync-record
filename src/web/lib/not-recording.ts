// "Nothing is being recorded" (ADR 0001, D5): what the host is told while no take runs. Pure: the views draw, the room feeds facts.
//
// A take starts only when the host presses "Start take" (or by auto take when a second person sits down). A host who sits alone and
// talks can believe the session records. Three things tell him: a steady chip while no take runs, a banner once he has spoken for
// about a minute, and a warning when he ends or leaves a session that holds (almost) no recording. A guest sees none of it.

import type { TakeView } from "../../shared/protocol.js";

/** Every number of the rule, in one place. dBFS and milliseconds unless the name says otherwise. */
export interface NotRecordingRule {
  /** A reading at or above this is speech. The level policy calls -50 the floor of speech; -40 is a talking voice at a normal distance and stays clear of keyboards and room noise. */
  speechAboveDb: number;
  /** Seconds that count as speech inside the window that make the banner appear ("about a minute in total"). */
  speechSeconds: number;
  /** The window those seconds are counted in: one minute of speech spread over three minutes of a meeting, not a minute of coughs over an hour. */
  windowSeconds: number;
  /** After a dismissal the banner stays away this long and the speech is counted from zero again. */
  returnAfterMs: number;
  /** The banner shows this many times in all (the first time and one return), until a take starts. */
  maxShows: number;
  /** A session with less recording than this, in seconds, counts as "only a few seconds" when it is ended or left. */
  fewSecondsBelow: number;
  /** A host who was never ready this long (or at all) opened the session and closed it at once: no leave warning. */
  readyAtLeastMs: number;
}

export const NOT_RECORDING_RULE: NotRecordingRule = {
  speechAboveDb: -40,
  speechSeconds: 60,
  windowSeconds: 180,
  returnAfterMs: 5 * 60 * 1000,
  maxShows: 2,
  fewSecondsBelow: 10,
  readyAtLeastMs: 30 * 1000,
};

// ---- the chip ----------------------------------------------------------------

export interface NotRecordingFacts {
  viewerIsHost: boolean;
  /** This device records (not a call-only device). */
  recordedDevice: boolean;
  /** The viewer holds a seat. */
  active: boolean;
  ended: boolean;
  /** A take runs. */
  running: boolean;
}

/**
 * The host's chip "nothing is being recorded". Only for the host on a device that records, in the session, while no take runs. A host on a
 * call-only device gets no chip: that device is not recorded at all and the page already says so with its own notice.
 */
export function showNotRecordingChip(facts: NotRecordingFacts): boolean {
  return facts.viewerIsHost && facts.recordedDevice && facts.active && !facts.ended && !facts.running;
}

// ---- the banner: speech without a take ----------------------------------------

/** What the escalation needs to know about the host right now. */
export interface SpeechEligibility {
  viewerIsHost: boolean;
  recordedDevice: boolean;
  active: boolean;
  ended: boolean;
  running: boolean;
  /** The host's own setup is finished (the microphone is open): a take would record him. */
  ready: boolean;
}

export function speechEligible(facts: SpeechEligibility): boolean {
  return showNotRecordingChip(facts) && facts.ready;
}

/**
 * Seconds of speech in a sliding window. A second counts when any reading in it reaches `speechAboveDb`; the readings come about ten
 * times a second, a gap in them (the monitor detached) counts as silence. The microphone being muted in the call does not matter:
 * a take records the raw microphone, so a muted host who talks would be recorded if a take ran.
 */
export class SpeechWatch {
  private seconds: number[] = [];

  constructor(private readonly rule: Pick<NotRecordingRule, "speechAboveDb" | "windowSeconds"> = NOT_RECORDING_RULE) {}

  push(atMs: number, peakDb: number): void {
    if (peakDb < this.rule.speechAboveDb) return;
    const second = Math.floor(atMs / 1000);
    if (this.seconds[this.seconds.length - 1] !== second) this.seconds.push(second);
  }

  count(atMs: number): number {
    const oldest = Math.floor(atMs / 1000) - this.rule.windowSeconds;
    this.seconds = this.seconds.filter((second) => second > oldest);
    return this.seconds.length;
  }

  clear(): void {
    this.seconds = [];
  }
}

/**
 * When the banner is up. It appears once the host has spoken `speechSeconds` seconds without a take, stays until he dismisses it or a
 * take starts, and after a dismissal returns once more when `returnAfterMs` have passed and he has spoken another `speechSeconds`.
 * `reset` (a take started) forgets everything, so the next gap between takes starts afresh.
 */
export class SpeechBannerGuard {
  private readonly watch: SpeechWatch;
  private shownAtLeastOnce = 0;
  private dismissedAtMs: number | null = null;
  private up = false;

  constructor(private readonly rule: NotRecordingRule = NOT_RECORDING_RULE) {
    this.watch = new SpeechWatch(rule);
  }

  /** The banner is up now (the caller also checks that the host is still eligible). */
  get shown(): boolean {
    return this.up;
  }

  /** One reading. Returns true when `shown` changed. */
  push(atMs: number, peakDb: number, eligible: boolean): boolean {
    const before = this.up;
    if (!eligible) {
      this.watch.clear();
      this.up = false;
      return before !== this.up;
    }
    if (this.up) return false;
    if (this.shownAtLeastOnce >= this.rule.maxShows) return false;
    if (this.dismissedAtMs !== null && atMs - this.dismissedAtMs < this.rule.returnAfterMs) return false;
    this.watch.push(atMs, peakDb);
    if (this.watch.count(atMs) >= this.rule.speechSeconds) {
      this.up = true;
      this.shownAtLeastOnce += 1;
      this.watch.clear();
    }
    return before !== this.up;
  }

  /** The host closed the banner. */
  dismiss(atMs: number): void {
    this.up = false;
    this.dismissedAtMs = atMs;
    this.watch.clear();
  }

  /** A take started (or the host is not eligible any more for good): forget the whole story. */
  reset(): void {
    this.up = false;
    this.shownAtLeastOnce = 0;
    this.dismissedAtMs = null;
    this.watch.clear();
  }
}

// ---- leaving ------------------------------------------------------------------

/** How much of the session was recorded, as far as this page knows. */
export interface RecordedTotal {
  /** Milliseconds of finished takes seen by this page. */
  ms: number;
  /** False when this page cannot tell (it opened in the middle of a session that already had finished takes): then no warning is given. */
  known: boolean;
}

/** The total at the moment the page learns the session's take for the first time. */
export function initialRecorded(take: TakeView): RecordedTotal {
  return { ms: 0, known: take.state === "recording" ? take.number === 1 : take.number === 0 };
}

/** The total after the take changed from `prev` to `next` (an event or the host's own answer). */
export function accrueRecorded(total: RecordedTotal, prev: TakeView, next: TakeView): RecordedTotal {
  if (!total.known) return total;
  if (prev.state === "recording" && next.state === "idle" && next.number === prev.number) {
    if (prev.startedAtServerMs === null || next.endedAtServerMs === null) return { ms: total.ms, known: false };
    return { ms: total.ms + Math.max(0, next.endedAtServerMs - prev.startedAtServerMs), known: true };
  }
  if (prev.state === "idle" && next.state === "recording" && next.number === prev.number + 1) return total;
  if (prev.number === next.number && prev.state === next.state) return total;
  return { ms: total.ms, known: false };
}

export interface LeaveFacts {
  viewerIsHost: boolean;
  recordedDevice: boolean;
  active: boolean;
  ended: boolean;
  /** Finished takes, as far as the page knows. */
  recorded: RecordedTotal;
  /** The running take's length so far, 0 while none runs. */
  runningMs: number;
  /** Milliseconds this host has been ready in the session (0 when never). */
  readyMs: number;
}

export type LeaveWarning = { kind: "nothing" } | { kind: "short"; seconds: number };

/**
 * What the host is told before he ends or leaves the session (or closes the tab), or null: a guest, a call-only device, a host who
 * was never ready long enough, a session with a real take, or one this page cannot judge.
 */
export function leaveWarning(facts: LeaveFacts, rule: NotRecordingRule = NOT_RECORDING_RULE): LeaveWarning | null {
  if (!facts.viewerIsHost || !facts.recordedDevice || !facts.active || facts.ended) return null;
  if (!facts.recorded.known || facts.readyMs < rule.readyAtLeastMs) return null;
  const totalMs = facts.recorded.ms + facts.runningMs;
  if (totalMs >= rule.fewSecondsBelow * 1000) return null;
  const seconds = Math.floor(totalMs / 1000);
  return seconds < 1 ? { kind: "nothing" } : { kind: "short", seconds };
}

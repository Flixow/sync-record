// Host-controlled takes, seen from one participant (ADR 0001, D5). Pure: the room feeds it the take it just learned about and
// the facts of this participant, and it says what to do. It remembers which takes it already acted on, so a duplicate event or
// the replay of the current take after the event stream reconnects can never start the same take twice, and can never restart
// a take the participant stopped by hand.

import type { ParticipantStatus, SessionSettings, TakeView } from "../../shared/protocol.js";
import type { CaptureMode } from "./support.js";

/** What the controller needs to know about this participant at the moment a take is applied. */
export interface TakeFacts {
  mode: CaptureMode;
  status: ParticipantStatus;
  /** The session has ended: no take concerns anybody any more. */
  ended: boolean;
  /** The microphone is open: the participant may start recording without another click. */
  ready: boolean;
  /** A recorder of this participant runs, or one is being started right now. */
  recording: boolean;
  /**
   * A recording run of this participant is open: it stays open while a lost microphone is being brought back, even when no recorder is
   * active at that moment. It ends with the take.
   */
  runOpen: boolean;
  /** The take number the running recorders belong to; null when they were started while no take ran. */
  runTake: number | null;
}

export interface TakeDecision {
  /** Stop the running recorders: the take they belong to is over (`takeStopped`). */
  stop: boolean;
  /** Start recording for the take (reuses the room's `start()`). */
  start: boolean;
  /** Recorders started before the host started the take now belong to it. */
  adopt: boolean;
}

const NOTHING: TakeDecision = { stop: false, start: false, adopt: false };

export class TakeController {
  /** Numbers of the takes this participant already started recording for (automatically or by hand). */
  private readonly attempted = new Set<number>();

  /** The participant started recording for take `number` by hand (the Start button): a later replay must not start it again. */
  markAttempted(number: number): void {
    this.attempted.add(number);
  }

  hasAttempted(number: number): boolean {
    return this.attempted.has(number);
  }

  /**
   * Decides for the current take. Safe to call again with the same take: after a start the take is marked, and a stop
   * is only ever asked for while recorders of a take run.
   */
  decide(take: TakeView, facts: TakeFacts): TakeDecision {
    // A device that cannot record never takes part in a take; a participant who is not in the session has nothing to start or stop.
    if (facts.mode !== "recorded" || facts.status !== "active" || facts.ended) return NOTHING;

    const open = facts.recording || facts.runOpen;
    if (take.state === "idle") {
      return { stop: open && facts.runTake !== null, start: false, adopt: false };
    }

    // A take is running. Recorders of an older take are stale (their stop event was missed): they end first.
    const stale = open && facts.runTake !== null && facts.runTake !== take.number;
    if (facts.recording && !stale) {
      this.attempted.add(take.number);
      return { stop: false, start: false, adopt: facts.runTake === null };
    }
    if (this.attempted.has(take.number) || !facts.ready) return { stop: stale, start: false, adopt: false };
    this.attempted.add(take.number);
    return { stop: stale, start: true, adopt: false };
  }
}

export interface TakeNotice {
  takeNumber: number;
  /** Server clock instant the running take started at; the view shows "running since mm:ss" from it. */
  sinceServerMs: number | null;
  /** What is still missing before this participant can record (empty: nothing, they only have to press Start). */
  missing: string[];
}

/**
 * What the participant is told while a take runs and they are not recording: since when it runs and what is missing.
 * Null when nothing is to be said (no take, already recording, a device that is never recorded, not in the session).
 */
export function takeNotice(take: TakeView, facts: Omit<TakeFacts, "runTake" | "runOpen">, missing: readonly string[]): TakeNotice | null {
  if (take.state !== "recording" || facts.mode !== "recorded" || facts.status !== "active" || facts.ended || facts.recording) return null;
  return { takeNumber: take.number, sinceServerMs: take.startedAtServerMs, missing: [...missing] };
}

/** True when two views describe the same take in the same state (a duplicate event or a replay). */
export function sameTake(a: TakeView, b: TakeView): boolean {
  return a.number === b.number && a.state === b.state && a.startedAtServerMs === b.startedAtServerMs && a.endedAtServerMs === b.endedAtServerMs;
}

/**
 * Whether the host's client should start the first take now: the host asked for it (`autoTake`), no take ever ran in this session
 * (a host who stopped a take does not get another one by itself), and a second person has a seat.
 */
export function autoTakeDue(facts: { settings: SessionSettings; take: TakeView; seatsUsed: number }): boolean {
  return facts.settings.autoTake && facts.take.number === 0 && facts.take.state === "idle" && facts.seatsUsed >= 2;
}

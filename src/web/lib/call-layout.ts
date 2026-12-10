/**
 * How the conversation stage arranges its tiles. Pure: tiles, the viewer's choice (mode, pin) and who spoke go in, an arrangement
 * comes out, so the rules are tested without a browser. The arrangement is only what the viewer sees; what is recorded is
 * one track per person whatever the layout (ADR 0001).
 *
 * There are at most MAX_PARTICIPANTS cameras and a few screens, so there is no paging, no overflow and no virtual list.
 */

import type { CallTile } from "./call-model.js";

export const LAYOUT_MODES = ["auto", "grid", "spotlight", "sidebar"] as const;
export type LayoutMode = (typeof LAYOUT_MODES)[number];

export function isLayoutMode(value: unknown): value is LayoutMode {
  return LAYOUT_MODES.includes(value as LayoutMode);
}

/**
 * Where the small tiles go next to the dominant one. `auto` floats them over the dominant picture as the picture-in-picture column
 * (bottom right on a wide window, top right on a phone; CSS decides), `bottom` and `right` give them a strip of their own.
 */
export type StripSide = "auto" | "bottom" | "right";

/** Why one tile dominates: somebody presents, the viewer pinned it, or it is the person who spoke last. */
export type FocusReason = "presentation" | "pin" | "speaker";

export type Arrangement =
  /** Equal tiles, `order` is the order of the tiles. */
  | { kind: "grid"; order: string[] }
  /** One dominant tile (`main`) and the others (`strip`) small beside or below it. */
  | { kind: "focus"; main: string; strip: string[]; side: StripSide; reason: FocusReason };

export interface LayoutInput {
  /** The tiles in the order of `callTiles`: screens first, then cameras with the local one first. */
  tiles: readonly CallTile[];
  mode: LayoutMode;
  /** The tile the viewer pinned; ignored when it is gone. */
  pinned: string | null;
  /** The camera tile of the active speaker (see `SpeakerTracker`), or null. */
  speaker: string | null;
  /** Keys of the screen tiles, the one that started sharing first at the front. */
  shareOrder: readonly string[];
}

/** Keys of `present` in the order they were first seen: the ones still there keep their place, new ones go to the end. */
export function trackOrder(previous: readonly string[], present: readonly string[]): string[] {
  const here = new Set(present);
  const kept = previous.filter((key) => here.has(key));
  const known = new Set(kept);
  return [...kept, ...present.filter((key) => !known.has(key))];
}

function focusOn(main: string, tiles: readonly CallTile[], side: StripSide, reason: FocusReason): Arrangement {
  return { kind: "focus", main, strip: tiles.map((tile) => tile.key).filter((key) => key !== main), side, reason };
}

/** The latest shared screen of those still shown. */
function latestScreen(tiles: readonly CallTile[], shareOrder: readonly string[]): string | null {
  const shown = new Set(tiles.filter((tile) => tile.kind === "screen").map((tile) => tile.key));
  for (let index = shareOrder.length - 1; index >= 0; index -= 1) {
    const key = shareOrder[index];
    if (key !== undefined && shown.has(key)) return key;
  }
  return null;
}

/** What `spotlight` and `sidebar` show when nothing is pinned or shared: the speaker, else the first other person, else whoever is there. */
function defaultFocus(tiles: readonly CallTile[], speaker: string | null): string | null {
  const keys = new Set(tiles.map((tile) => tile.key));
  if (speaker !== null && keys.has(speaker)) return speaker;
  const remote = tiles.find((tile) => tile.kind === "camera" && !tile.member.local);
  return (remote ?? tiles[0])?.key ?? null;
}

export function layoutCall(input: LayoutInput): Arrangement {
  const { tiles, mode } = input;
  const keys = new Set(tiles.map((tile) => tile.key));
  const pinned = input.pinned !== null && keys.has(input.pinned) ? input.pinned : null;
  const everyone = (): Arrangement => ({ kind: "grid", order: tiles.map((tile) => tile.key) });
  if (tiles.length <= 1) return everyone();
  const side: StripSide = mode === "spotlight" ? "bottom" : mode === "sidebar" ? "right" : "auto";
  // A pin is the viewer saying "this one": it wins over the mode, also over a shared screen.
  if (pinned !== null) return focusOn(pinned, tiles, side, "pin");
  if (mode === "grid") return everyone();
  // `auto` is the floating layout (S-1127, direction B): one picture fills the window, the others float over it. It is the speaker
  // layout with the strip as picture-in-picture: a shared screen first, else the speaker, else the first other person. A shared
  // screen keeps the strip beside it, not over it: slides put text in the corner the pictures would cover.
  const screen = latestScreen(tiles, input.shareOrder);
  if (screen !== null) return focusOn(screen, tiles, side === "auto" ? "right" : side, "presentation");
  const main = defaultFocus(tiles, input.speaker);
  return main === null ? everyone() : focusOn(main, tiles, side, "speaker");
}

/** A speaker who keeps talking is not replaced; a newcomer takes over only after this long, so the picture does not jump at every cough. */
export const SPEAKER_DWELL_MS = 1500;

/**
 * The active speaker with some patience: the current one stays while they speak and, after they stop, until somebody else has
 * spoken for `dwellMs` without a break. Nobody speaking keeps the last speaker. `update` is given the clock, so it is testable.
 */
export class SpeakerTracker {
  private active: string | null = null;
  private candidate: string | null = null;
  private since = 0;

  constructor(private readonly dwellMs = SPEAKER_DWELL_MS) {}

  /** `speaking` are the keys that make sound now. Returns the active key and, when a change is pending, the ms until it can happen. */
  update(now: number, speaking: readonly string[]): { active: string | null; pendingMs: number | null } {
    if (this.active !== null && speaking.includes(this.active)) {
      this.candidate = null;
      return { active: this.active, pendingMs: null };
    }
    const challenger = this.candidate !== null && speaking.includes(this.candidate) ? this.candidate : (speaking[0] ?? null);
    if (challenger === null) {
      this.candidate = null;
      return { active: this.active, pendingMs: null };
    }
    if (challenger !== this.candidate) {
      this.candidate = challenger;
      this.since = now;
    }
    const waited = now - this.since;
    if (waited >= this.dwellMs) {
      this.active = challenger;
      this.candidate = null;
      return { active: this.active, pendingMs: null };
    }
    return { active: this.active, pendingMs: this.dwellMs - waited };
  }

  /** Forget a key that has no tile any more. */
  drop(key: string): void {
    if (this.active === key) this.active = null;
    if (this.candidate === key) this.candidate = null;
  }
}

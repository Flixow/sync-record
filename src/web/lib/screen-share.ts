// Screen sharing (ADR 0001, D8). A share is one captured screen stream owned by the room; while a take runs it is also recorded by
// one screen recorder (one segment per recorder run: screen.webm, screen-2.webm, ...). Stopping a share never ends the take, the
// microphone and camera keep recording. Pure rules, so the room and the tests agree.

import type { TrackKind } from "../../shared/protocol.js";

/** What the rules need to know about a recorder. */
export interface RecorderState {
  kind: TrackKind;
  active: boolean;
}

export interface ScreenControls {
  /** "Share screen" may be pressed: the participant is in the conversation or recording, and nothing is shared yet. */
  share: boolean;
  /** "Stop sharing" may be pressed: a screen is being shared. */
  stop: boolean;
}

/**
 * A share belongs to the conversation, not to a take (ADR 0001, D8): it can start and stop at any time, takes only decide
 * whether the shared screen is also recorded. `inConversation` is true while the call is connected or a recorder runs;
 * `busy` is true while the picker is open or a share is starting.
 */
export function screenControls(inConversation: boolean, sharing: boolean, busy: boolean): ScreenControls {
  return { share: inConversation && !busy && !sharing, stop: sharing };
}

/** The take is over only when no recorder of any kind is left running; a stopped screen alone does not end it. */
export const takeContinues = (recorders: readonly RecorderState[]): boolean => recorders.some((recorder) => recorder.active);

/**
 * Options of the screen picker. "exclude" removes the browser's "share this tab instead" switch from the sharing bar, so
 * a change of window is a Stop and a new Share: a new, visible segment (the recording of one share cannot change what it
 * shows without leaving a trace). Browsers that do not know the option ignore it.
 */
export function displayCaptureOptions(): DisplayMediaStreamOptions {
  return { video: { frameRate: { ideal: 30 } }, audio: false, surfaceSwitching: "exclude" } as DisplayMediaStreamOptions;
}

/** Position (1-based) of a recorder among the recorders of its kind in this take: "Screen 2" is the second share. */
export function segmentNumber<T extends { kind: TrackKind }>(recorders: readonly T[], recorder: T): number {
  return recorders.filter((item) => item.kind === recorder.kind).indexOf(recorder) + 1;
}

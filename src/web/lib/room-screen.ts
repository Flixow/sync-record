// Which screen the room page shows. Pure: one decision instead of conditions spread over the view.

import type { ParticipantStatus } from "../../shared/protocol.js";
import type { RoomMode } from "./room.js";

export type RoomScreen =
  /** The browser can neither record nor take part in a conversation. */
  | "unsupported"
  /** The token is not accepted, or the session is gone. */
  | "fatal"
  /** Another tab holds the recording lock of this session. */
  | "locked"
  /** Waiting for the first answer of the collector. */
  | "loading"
  /** In the lobby until the host lets this person in. */
  | "lobby"
  | "removed"
  | "left"
  /** Takes part in the conversation only: no setup and no take UI. */
  | "callOnly"
  /** The conversation, the take bar and the recording setup. */
  | "conversation";

export interface RoomScreenFacts {
  mode: RoomMode;
  fatal: "invalid" | "notFound" | null;
  lock: "checking" | "held" | "blocked";
  loaded: boolean;
  status: ParticipantStatus;
}

export function roomScreen(facts: RoomScreenFacts): RoomScreen {
  if (facts.mode === "unsupported") return "unsupported";
  if (facts.fatal) return "fatal";
  if (facts.lock === "blocked") return "locked";
  if (facts.lock === "checking" || !facts.loaded) return "loading";
  if (facts.status === "waiting") return "lobby";
  if (facts.status === "removed") return "removed";
  if (facts.status === "left") return "left";
  return facts.mode === "callOnly" ? "callOnly" : "conversation";
}

// What the host is told after pressing Mute (or Mute everyone). Pure: keys and parameters, the room owns the words.

import type { MuteResponse } from "../../shared/protocol.js";
import type { MessageKey } from "../i18n/index.js";

export interface MuteNotice {
  kind: "info" | "warn";
  key: MessageKey;
  params: Record<string, string | number>;
}

/** The answer to muting one person. A mute that worked needs no notice: the person's tile shows it. */
export function muteNotice(response: MuteResponse, name: string): MuteNotice | null {
  if (response.muted.length > 0) return null;
  if (response.skipped === "not_in_call") return { kind: "warn", key: "mod.mute.notInCall", params: { name } };
  return { kind: "info", key: "mod.mute.alreadyOff", params: { name } };
}

/** The answer to "Mute everyone": a notice only when nobody had a live microphone. */
export function muteAllNotice(response: MuteResponse): MuteNotice | null {
  return response.muted.length === 0 ? { kind: "info", key: "mod.muteAll.nobody", params: {} } : null;
}

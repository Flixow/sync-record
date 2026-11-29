// Turns an answer of the collector into a sentence for the person. Pure: callers pass `t`.

import { MAX_PARTICIPANTS } from "../../shared/protocol.js";
import type { MessageKey } from "../i18n/index.js";
import { ApiError } from "./api.js";

const KEYS: Readonly<Record<string, MessageKey>> = {
  session_locked: "err.code.session_locked",
  session_full: "err.code.session_full",
  join_limit: "err.code.join_limit",
  lobby_full: "err.code.lobby_full",
  rate_limited: "err.code.rate_limited",
  removed: "err.code.removed",
  not_admitted: "err.code.not_admitted",
  left: "err.code.left",
  session_ended: "err.code.session_ended",
  take_running: "err.code.take_running",
  no_take: "err.code.no_take",
  host_only: "err.code.host_only",
  cannot_target_host: "err.code.cannot_target_host",
  not_active: "err.code.not_active",
  not_waiting: "err.code.not_waiting",
  call_disabled: "err.code.call_disabled",
  call_unavailable: "err.code.call_unavailable",
};

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** The sentence for a known refusal code, or null for a code the product has no wording for. */
export function describeCode(code: string, body: Record<string, unknown>, t: Translate): string | null {
  const key = KEYS[code];
  if (!key) return null;
  const seconds = typeof body.retryAfterSeconds === "number" ? body.retryAfterSeconds : 60;
  return t(key, { max: MAX_PARTICIPANTS, seconds });
}

/** What to show for any failure: the wording of a known code, else the generic message with the raw code. */
export function describeError(error: unknown, t: Translate): string {
  if (error instanceof ApiError) return describeCode(error.code, error.body, t) ?? t("err.generic", { message: error.code });
  return t("err.generic", { message: error instanceof Error ? error.message : String(error) });
}

// The shape of a "Suggest shorts" run, shared by the server (src/server/post/shorts-suggest.ts) and the page.

import type { ClipSuggestion } from "./clips.js";

export interface ShortsRunParams {
  /** How many proposals the rules may return. */
  limit: number;
  /** The host asked for the language model (the checkbox); it is only used when the server has one. */
  llm: boolean;
  /** How many shorts the model is asked for. */
  count: number;
}

/** What a finished run found. */
export interface ShortsRunResult {
  suggestions: ClipSuggestion[];
  /** Who cut the list: the language model ("agent") or the built-in rules ("rule", also when the model failed). */
  source: "agent" | "rule";
  llmUsed: boolean;
  /** The server has a language model configured. */
  llmAvailable: boolean;
  /** The model was asked for (the request opted in and the server has one). */
  llmAsked: boolean;
  /** Why the model's answer was not used ("http_401", "timeout", "not_json", "no_valid_shorts", ...); null when it was used or not asked. */
  llmFailure: string | null;
}

/** The reason classes of a run that failed: "transcript_missing", "interrupted" (the server restarted while it ran), "server_error". */
export type ShortsRunError = "transcript_missing" | "interrupted" | "server_error";

export interface ShortsRun {
  id: string;
  status: "running" | "done" | "failed";
  /** While running: "transcript", "rules" or "model". */
  stage: string | null;
  params: ShortsRunParams;
  startedAtMs: number;
  endedAtMs: number | null;
  error: ShortsRunError | null;
  /** Free text of an unexpected failure (a server error), for the details of the error banner. */
  detail: string | null;
  result: ShortsRunResult | null;
}

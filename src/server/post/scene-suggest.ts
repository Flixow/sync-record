import { suggestClips } from "../../shared/clips.js";
import { planSegments, overridesFor, spansFor, type Span } from "../../shared/scene-plan.js";
import type { SceneOverride } from "../../shared/scenes.js";
import { DEFAULT_SILENCE, detectSilences } from "../../shared/silence.js";
import { HttpError } from "../errors.js";
import { languageOf, speakerLevels, transcriptOf } from "./api-publish.js";
import type { PostProduction } from "./index.js";
import { activityTracks, resolveScenes } from "./layout-plan.js";
import { microphoneLevels } from "./mic-levels.js";
import { createLlmClient, llmScenePlan } from "./llm.js";
import { modelOffer } from "./model-offer.js";
import { scenesPlace } from "./model-places.js";
import { currentKey, keep, readResults } from "./model-results.js";
import type { ModelPlaceView, ResultKey } from "../../shared/model-results.js";
import { readScenes } from "./scenes-store.js";

/** The rule-based fallback only points at silences at least this long as "could go". */
const LONG_SILENCE_MS = 4000;
const MAX_RULE_CUTS = 10;
const MAX_RULE_HIGHLIGHTS = 3;

export interface SceneSuggestion {
  /** "llm": the model chose the layouts; "rules": no model (or it failed), so there are no overrides and the lists come from rules. */
  source: "llm" | "rules";
  /** True when this request made the answer (a successful click); false when it is the kept one shown again: its overrides are not to be applied a second time. */
  fresh: boolean;
  llmAvailable: boolean;
  /** Short code of why a requested model did not answer; null otherwise. */
  llmFailure: string | null;
  /** How many segments were described to the model (0 on the rules path). */
  segments: number;
  /** Plain scene overrides, ready for the editor's own undo history. Empty on the rules path. */
  overrides: SceneOverride[];
  /** Stretches worth featuring and stretches that could go; advisory, nothing is applied. `reason` is free text from the model, or a code on the rules path. */
  highlights: Span[];
  cuts: Span[];
  /** The estimate of the next click and what the kept answer says about the episode now. */
  model: ModelPlaceView;
}

/** What is shown after a read: the kept answer's result (null: nothing kept, so nothing to show before a click). */
export interface SceneSuggestionRead {
  result: SceneSuggestion | null;
  model: ModelPlaceView;
}

/**
 * A scene plan suggestion for a project. Never changes the project: the host's browser applies the overrides to its own
 * (undoable, hand-editable) plan. With no model, a failing model or an unusable answer the plan stays as the rules made it,
 * and a kept answer of an earlier click stays kept. Only a successful answer to `useModel` replaces it. `read` asks nothing of the model.
 */
export async function suggestScenePlan(post: PostProduction, sid: string, useModel: boolean, read = false): Promise<SceneSuggestion | SceneSuggestionRead> {
  const project = await post.store.require(sid);
  const dir = post.store.dir(sid);
  // a read on a server without a model, for a project with nothing kept, has nothing to say: it costs nothing
  if (read && post.config.post.llm === null && (await readResults(dir)).scenes === null) return { result: null, model: { offer: modelOffer(null, null, null), kept: null } };
  const transcript = await transcriptOf(post, sid);
  const file = await readScenes(dir);
  const notPrepared = (error: unknown): never => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(409, "not_prepared");
    throw error;
  };
  const scenes = await resolveScenes(project, dir, file.plan).catch(notPrepared);
  const tracks = await activityTracks(project, dir).catch(notPrepared);
  const settings = post.config.post.llm;
  const llmAvailable = settings !== null;
  const key = (await currentKey(dir)) as ResultKey;
  const segments = planSegments(scenes, tracks, transcript.words);
  const screens = new Set(tracks.filter((track) => track.kind === "screen").map((track) => track.id));
  const llm = createLlmClient(useModel ? settings : null);
  const choices = llm.enabled ? await llmScenePlan(llm, segments) : null;
  const rules = async (): Promise<Pick<SceneSuggestion, "highlights" | "cuts">> => {
    const levels = [...(await microphoneLevels(project, dir).catch(notPrepared)).levels.values()];
    const cuts = detectSilences(levels, project.durationMs, DEFAULT_SILENCE)
      .filter((silence) => silence.endMs - silence.startMs >= LONG_SILENCE_MS)
      .slice(0, MAX_RULE_CUTS)
      .map((silence): Span => ({ s: silence.startMs, e: silence.endMs, reason: "silence" }));
    const clips = suggestClips({ words: transcript.words, levels: await speakerLevels(project, dir), highlights: project.highlights.map((h) => ({ tMs: h.atMs })), durationMs: project.durationMs, limit: MAX_RULE_HIGHLIGHTS }, { lang: languageOf(transcript) });
    const highlights = clips.map((clip): Span => ({ s: clip.s, e: clip.e, reason: clip.reasons[0] ?? "complete-thought" }));
    return { highlights, cuts };
  };
  if (choices !== null) {
    const answer = { overrides: overridesFor(scenes, segments, choices, screens), ...spansFor(segments, choices) };
    await keep(dir, "scenes", key, { segments: segments.length, ranges: segments.map((segment): [number, number] => [segment.s, segment.e]), ...answer });
  }
  const model = scenesPlace(settings, await readResults(dir), key, segments);
  const kept = (await readResults(dir)).scenes;
  const made = (): SceneSuggestion | null => (kept === null ? null : { source: "llm", fresh: choices !== null, llmAvailable, llmFailure: null, segments: kept.value.segments, overrides: kept.value.overrides, highlights: kept.value.highlights, cuts: kept.value.cuts, model });
  // the kept answer is shown while the model's result is selected; with the rules selected, the rules' lists
  const showKept = kept !== null && kept.use === "model";
  if (read) {
    if (kept === null) return { result: null, model };
    return { result: showKept ? made() : { source: "rules", fresh: false, llmAvailable, llmFailure: null, segments: 0, overrides: [], ...(await rules()), model }, model };
  }
  // a click that was answered (or failed with a kept answer selected) gives the kept answer; a request that did not ask the model gives the rules
  if (choices !== null || (showKept && llm.enabled)) {
    const answer = made() as SceneSuggestion;
    // a failed click leaves the kept answer and says so; a successful one is the fresh answer
    return { ...answer, llmFailure: choices !== null ? null : (llm.enabled ? (llm.lastFailure ?? "bad_answer") : null) };
  }
  return { source: "rules", fresh: false, llmAvailable, llmFailure: llm.enabled ? (llm.lastFailure ?? "bad_answer") : null, segments: 0, overrides: [], ...(await rules()), model };
}

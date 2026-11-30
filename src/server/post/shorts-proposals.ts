// The proposals of a project, kept on the server (`shorts-proposals.json`): the two or three shorts the rules find as soon as the
// transcript exists (no model, no click), the list a priced model run replaced them with, and which of them the host discarded.
// Every list carries the key it was made from (hash of the transcript, revision of the episode edit): a list whose key is not
// the current one is recomputed by the rules before anyone sees it, so a stale proposal is never shown as current.
//
// Nothing here calls a language model. The model is only reached by `ShortsRuns` (shorts-suggest.ts), on an explicit request.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CLIP_LIMIT, suggestClips, type ClipSuggestion } from "../../shared/clips.js";
import { isRemoved } from "../../shared/edl.js";
import { buildShortsPrompt } from "../../shared/shorts.js";
import { estimateRun, KNOWN_PRICES, pickAutomatic, sameKey, type ModelOffer, type ModelPrice, type ProposalsKey, type ProposalsView, type ShortsProposalsFile } from "../../shared/shorts-proposals.js";
import { SHORTS_DEFAULT_COUNT } from "../../shared/shorts.js";
import { languageOf, speakerLevels } from "./api-publish.js";
import { readEdl } from "./edl-store.js";
import type { PostProduction } from "./index.js";
import { ANTHROPIC_THINKING_HEADROOM_TOKENS, llmTransport } from "./llm.js";
import { writeJson } from "./projects.js";
import { MAX_ANSWER_TOKENS } from "./shorts-agent.js";
import { TRANSCRIPT_FILE } from "./transcribe.js";
import type { TranscriptFile } from "../../shared/transcript.js";

export const PROPOSALS_FILE = "shorts-proposals.json";

/** What the proposals are computed from; null when the project has no transcript. */
interface Inputs {
  key: ProposalsKey;
  transcript: TranscriptFile;
  removed: { s: number; e: number }[];
}

/** A model name of a hosted vendor: a gateway on a local address in front of one is still a paid cloud service. */
const HOSTED_MODEL = /^(anthropic|openai|google|claude|gpt|gemini|o\d)\b|\/(claude|gpt|gemini)/i;

export class ShortsProposals {
  /** One change at a time per project: the transcript hook, a page opening, a discard and a finished model run must not interleave. */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly post: () => PostProduction) {}

  private file(sid: string): string {
    return path.join(this.post().store.dir(sid), PROPOSALS_FILE);
  }

  private locked<T>(sid: string, work: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(sid) ?? Promise.resolve()).then(work);
    this.chains.set(sid, next.catch(() => undefined));
    return next;
  }

  private async read(sid: string): Promise<ShortsProposalsFile | null> {
    try {
      const file = JSON.parse(await readFile(this.file(sid), "utf8")) as ShortsProposalsFile;
      return file.schemaVersion === 1 && Array.isArray(file.proposals) ? file : null;
    } catch {
      return null;
    }
  }

  private async inputs(sid: string): Promise<Inputs | null> {
    const dir = this.post().store.dir(sid);
    let raw: Buffer;
    try {
      raw = await readFile(path.join(dir, TRANSCRIPT_FILE));
    } catch {
      return null;
    }
    const edl = await readEdl(dir);
    return { key: { transcript: createHash("sha1").update(raw).digest("hex").slice(0, 16), edlRev: edl.rev }, transcript: JSON.parse(raw.toString("utf8")) as TranscriptFile, removed: edl.removed };
  }

  /** The words the episode edit keeps: a short plays without the removed stretches, so nothing in them is proposed. */
  private keptWords(inputs: Inputs): TranscriptFile["words"] {
    const edl = { removed: inputs.removed };
    return inputs.removed.length === 0 ? inputs.transcript.words : inputs.transcript.words.filter((word) => !isRemoved(edl, (word.s + word.e) / 2));
  }

  /** The rules' candidates, best first: pure computation over the transcript and the microphone levels, no model. */
  private async candidates(sid: string, inputs: Inputs): Promise<ClipSuggestion[]> {
    const post = this.post();
    const dir = post.store.dir(sid);
    const project = await post.store.require(sid);
    return suggestClips(
      { words: this.keptWords(inputs), levels: await speakerLevels(project, dir), highlights: project.highlights.map((h) => ({ tMs: h.atMs })), durationMs: project.durationMs, limit: DEFAULT_CLIP_LIMIT },
      { lang: languageOf(inputs.transcript) },
    );
  }

  private async computeRules(sid: string, inputs: Inputs, discarded: string[], runId: string | null): Promise<ShortsProposalsFile> {
    const file: ShortsProposalsFile = { schemaVersion: 1, key: inputs.key, createdAtMs: Date.now(), source: "rule", runId, proposals: pickAutomatic(await this.candidates(sid, inputs), discarded), discarded };
    await writeJson(this.file(sid), file);
    return file;
  }

  /**
   * Computes the rule proposals for the project as it is now and stores them (the transcript job calls this when it succeeds).
   * Discarded proposals stay discarded, also across a change of the transcript or the edit (their ids stay while the words do). Resolves to null when there is no transcript.
   */
  refresh(sid: string, runId: string | null = null): Promise<ShortsProposalsFile | null> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      if (inputs === null) return null;
      const old = await this.read(sid);
      // a discard is the host's decision about a short, and a rule proposal keeps its id while its words are the same: it carries over an edit
      return this.computeRules(sid, inputs, old?.discarded ?? [], runId);
    });
  }

  /** Stores the list a priced model run made (it replaces the rules' list until the transcript or the edit changes). */
  storeModel(sid: string, runId: string, proposals: ClipSuggestion[]): Promise<void> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      if (inputs === null) return;
      const old = await this.read(sid);
      await writeJson(this.file(sid), { schemaVersion: 1, key: inputs.key, createdAtMs: Date.now(), source: "agent", runId, proposals, discarded: old?.discarded ?? [] } satisfies ShortsProposalsFile);
    });
  }

  /** Takes one proposal off the list for good (an id stays on the list of discards across a change of the transcript or the edit). Resolves to whether the id was on it. */
  discard(sid: string, id: string): Promise<boolean> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      const file = await this.read(sid);
      if (inputs === null || file === null || !sameKey(file.key, inputs.key) || !file.proposals.some((clip) => clip.id === id)) return false;
      if (!file.discarded.includes(id)) await writeJson(this.file(sid), { ...file, discarded: [...file.discarded, id] });
      return true;
    });
  }

  /** What the Shorts step shows: the stored list (recomputed first when stale or missing) and what asking the model would cost. */
  view(sid: string): Promise<ProposalsView> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      if (inputs === null) return { status: "no_transcript", proposals: [], source: "rule", runId: null, createdAtMs: 0, model: this.offer(null) } satisfies ProposalsView;
      let file = await this.read(sid);
      if (file === null || !sameKey(file.key, inputs.key)) file = await this.computeRules(sid, inputs, file?.discarded ?? [], null);
      return { status: "ready", proposals: file.proposals.filter((clip) => !file.discarded.includes(clip.id)), source: file.source, runId: file.runId, createdAtMs: file.createdAtMs, model: await this.estimate(sid, inputs) } satisfies ProposalsView;
    });
  }

  // ---- the price of one model run ------------------------------------------------------------------------------------------

  private priceOf(): ModelPrice | null {
    const llm = this.post().config.post.llm;
    if (llm === null) return null;
    if (llm.priceInUsdPerMTok !== undefined && llm.priceOutUsdPerMTok !== undefined) return { inUsdPerMTok: llm.priceInUsdPerMTok, outUsdPerMTok: llm.priceOutUsdPerMTok };
    return KNOWN_PRICES[llm.model] ?? null;
  }

  private offer(estimate: ModelOffer["estimate"]): ModelOffer {
    const llm = this.post().config.post.llm;
    return { available: llm !== null, // a loopback address in front of the Anthropic API (a proxy) is still the paid service
      local: llm !== null && llm.provider !== "anthropic" && !HOSTED_MODEL.test(llm.model) && llm.url !== null && llmTransport(llm.url)?.local === true, model: llm?.model ?? null, estimate: llm === null ? null : estimate };
  }

  /** The estimate for the run as it would be sent now: the same prompt the run builds, from the words the episode edit keeps. */
  private async estimate(sid: string, inputs: Inputs): Promise<ModelOffer> {
    const llm = this.post().config.post.llm;
    if (llm === null) return this.offer(null);
    const project = await this.post().store.require(sid);
    const prompt = buildShortsPrompt({ words: this.keptWords(inputs), highlights: project.highlights.map((h) => ({ tMs: h.atMs })), durationMs: project.durationMs, count: SHORTS_DEFAULT_COUNT, removed: inputs.removed });
    if (prompt === null) return this.offer(null);
    const maxOutputTokens = MAX_ANSWER_TOKENS + (llm.provider === "anthropic" ? ANTHROPIC_THINKING_HEADROOM_TOKENS : 0);
    return this.offer(estimateRun({ promptChars: prompt.system.length + prompt.user.length, maxOutputTokens, price: this.priceOf() }));
  }
}

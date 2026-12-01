// The proposals of a project, kept on the server (`shorts-proposals.json`): two lists side by side. The rules' list (the two or three
// shorts found as soon as the transcript exists: no model, no click) and the model's list (what a priced click made), each with the
// proposals the host discarded from it. Both carry the key they were made from (hash of the transcript, revision of the episode edit).
// A rules list whose key is not the current one is recomputed before anyone sees it. A model list is never recomputed, replaced
// or removed by anything but the next priced click: when the episode changed since, the view says so and marks the proposals that no
// longer fit, without asking the model again.
//
// Nothing here calls a language model. The model is only reached by `ShortsRuns` (shorts-suggest.ts), on an explicit request.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CLIP_LIMIT, suggestClips, type ClipSuggestion } from "../../shared/clips.js";
import { isRemoved } from "../../shared/edl.js";
import { buildShortsPrompt } from "../../shared/shorts.js";
import { estimateRun, KNOWN_PRICES, outdatedProposals, pickAutomatic, sameKey, type ModelOffer, type ModelPrice, type ProposalList, type ProposalsKey, type ProposalsView, type ShortsProposalsFile, type StoredList } from "../../shared/shorts-proposals.js";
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

  /** The stored file; null when there is none. A file of the first schema (one list, rules or model) is read as the list it was. */
  private async read(sid: string): Promise<ShortsProposalsFile | null> {
    try {
      const file = JSON.parse(await readFile(this.file(sid), "utf8")) as ShortsProposalsFile | LegacyFile;
      if (file.schemaVersion === 2) return Array.isArray(file.rules?.proposals ?? []) ? file : null;
      if (file.schemaVersion === 1 && Array.isArray(file.proposals)) {
        const list: StoredList = { key: file.key, createdAtMs: file.createdAtMs, runId: file.runId, proposals: file.proposals, discarded: file.discarded };
        return file.source === "agent" ? { schemaVersion: 2, rules: null, model: list } : { schemaVersion: 2, rules: list, model: null };
      }
      return null;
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

  /** Recomputes the rules' list and stores it next to the model's list (which stays as it is). */
  private async computeRules(sid: string, inputs: Inputs, old: ShortsProposalsFile | null, runId: string | null): Promise<ShortsProposalsFile> {
    const discarded = old?.rules?.discarded ?? [];
    const rules: StoredList = { key: inputs.key, createdAtMs: Date.now(), runId, proposals: pickAutomatic(await this.candidates(sid, inputs), discarded), discarded };
    const file: ShortsProposalsFile = { schemaVersion: 2, rules, model: old?.model ?? null };
    await writeJson(this.file(sid), file);
    return file;
  }

  /**
   * Computes the rules' proposals for the project as it is now and stores them (the transcript job and "propose again" call this).
   * Discarded proposals stay discarded, also across a change of the transcript or the edit (their ids stay while the words do). The
   * model's list is not touched. Resolves to null when there is no transcript.
   */
  refresh(sid: string, runId: string | null = null): Promise<ShortsProposalsFile | null> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      if (inputs === null) return null;
      return this.computeRules(sid, inputs, await this.read(sid), runId);
    });
  }

  /** Stores the list a priced model run made. It replaces the model's earlier list (the page said so before the click) and nothing else: the rules' list stays. */
  storeModel(sid: string, runId: string, proposals: ClipSuggestion[]): Promise<void> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      if (inputs === null) return;
      const old = await this.read(sid);
      const model: StoredList = { key: inputs.key, createdAtMs: Date.now(), runId, proposals, discarded: [] };
      await writeJson(this.file(sid), { schemaVersion: 2, rules: old?.rules ?? null, model } satisfies ShortsProposalsFile);
    });
  }

  /** Takes one proposal off a list for good (the rules' list keeps its discards across a change of the transcript or the edit). Resolves to whether the id was on that list. */
  discard(sid: string, list: ProposalList, id: string): Promise<boolean> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      const file = await this.read(sid);
      if (inputs === null || file === null) return false;
      const target = list === "rule" ? file.rules : file.model;
      // a rules list that is stale is recomputed by the next view: its ids are only good against the current key
      if (target === null || (list === "rule" && !sameKey(target.key, inputs.key)) || !target.proposals.some((clip) => clip.id === id)) return false;
      if (!target.discarded.includes(id)) {
        const next = { ...target, discarded: [...target.discarded, id] };
        await writeJson(this.file(sid), { ...file, ...(list === "rule" ? { rules: next } : { model: next }) } satisfies ShortsProposalsFile);
      }
      return true;
    });
  }

  /**
   * What the Shorts step shows: the rules' list (recomputed first when stale or missing), the model's list as it was made with what
   * the episode edit since has done to it, and what asking the model again would cost (and replace).
   */
  view(sid: string): Promise<ProposalsView> {
    return this.locked(sid, async () => {
      const inputs = await this.inputs(sid);
      const empty = { proposals: [], runId: null, createdAtMs: 0 };
      if (inputs === null) return { status: "no_transcript", rules: empty, modelList: null, model: this.offer(null, null) } satisfies ProposalsView;
      let file = await this.read(sid);
      if (!file?.rules || !sameKey(file.rules.key, inputs.key)) file = await this.computeRules(sid, inputs, file, null);
      const rules = file.rules as StoredList;
      const kept = (list: StoredList) => list.proposals.filter((clip) => !list.discarded.includes(clip.id));
      const made = file.model;
      const modelList = made === null ? null : {
        proposals: kept(made),
        runId: made.runId,
        createdAtMs: made.createdAtMs,
        staleness: {
          edited: made.key.edlRev !== inputs.key.edlRev,
          transcriptChanged: made.key.transcript !== inputs.key.transcript,
          outdated: outdatedProposals({ proposals: kept(made) }, inputs.removed, made.key.transcript !== inputs.key.transcript),
        },
      };
      return {
        status: "ready",
        rules: { proposals: kept(rules), runId: rules.runId, createdAtMs: rules.createdAtMs },
        modelList,
        model: await this.estimate(sid, inputs, modelList === null ? null : { createdAtMs: modelList.createdAtMs, count: modelList.proposals.length }),
      } satisfies ProposalsView;
    });
  }

  // ---- the price of one model run ------------------------------------------------------------------------------------------

  private priceOf(): ModelPrice | null {
    const llm = this.post().config.post.llm;
    if (llm === null) return null;
    if (llm.priceInUsdPerMTok !== undefined && llm.priceOutUsdPerMTok !== undefined) return { inUsdPerMTok: llm.priceInUsdPerMTok, outUsdPerMTok: llm.priceOutUsdPerMTok };
    return KNOWN_PRICES[llm.model] ?? null;
  }

  private offer(estimate: ModelOffer["estimate"], replaces: ModelOffer["replaces"]): ModelOffer {
    const llm = this.post().config.post.llm;
    return { available: llm !== null, // a loopback address in front of the Anthropic API (a proxy) is still the paid service
      local: llm !== null && llm.provider !== "anthropic" && !HOSTED_MODEL.test(llm.model) && llm.url !== null && llmTransport(llm.url)?.local === true, model: llm?.model ?? null, estimate: llm === null ? null : estimate, replaces };
  }

  /** The estimate for the run as it would be sent now: the same prompt the run builds, from the words the episode edit keeps. */
  private async estimate(sid: string, inputs: Inputs, replaces: ModelOffer["replaces"]): Promise<ModelOffer> {
    const llm = this.post().config.post.llm;
    if (llm === null) return this.offer(null, replaces);
    const project = await this.post().store.require(sid);
    const prompt = buildShortsPrompt({ words: this.keptWords(inputs), highlights: project.highlights.map((h) => ({ tMs: h.atMs })), durationMs: project.durationMs, count: SHORTS_DEFAULT_COUNT, removed: inputs.removed });
    if (prompt === null) return this.offer(null, replaces);
    const maxOutputTokens = MAX_ANSWER_TOKENS + (llm.provider === "anthropic" ? ANTHROPIC_THINKING_HEADROOM_TOKENS : 0);
    return this.offer(estimateRun({ promptChars: prompt.system.length + prompt.user.length, maxOutputTokens, price: this.priceOf() }), replaces);
  }
}

/** The first schema of the file: one list, made by the rules or by the model. */
interface LegacyFile {
  schemaVersion: 1;
  key: ProposalsKey;
  createdAtMs: number;
  source: "rule" | "agent";
  runId: string | null;
  proposals: ClipSuggestion[];
  discarded: string[];
}

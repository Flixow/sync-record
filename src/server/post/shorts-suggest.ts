// A "Suggest shorts" run: started by a click, executed on the server whatever the browser does (a refresh, a closed tab, a proxy
// that cuts a long request), and stored next to the project (`shorts-suggest.json`) so that the page finds the progress or the
// result again. One run per project at a time: a second click while a run is active gets that run back, not a second model
// request. The model call is the slow part (up to SHORTS_TIMEOUT_MS), which is why the HTTP request does not wait for it.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { suggestClips } from "../../shared/clips.js";
import { isRemoved } from "../../shared/edl.js";
import type { ShortsRun, ShortsRunParams, ShortsRunResult } from "../../shared/shorts-run.js";
import { HttpError } from "../errors.js";
import { languageOf, speakerLevels, transcriptOf } from "./api-publish.js";
import { readEdl } from "./edl-store.js";
import type { PostProduction } from "./index.js";
import { createLlmClient, DEFAULT_SHORTS_TIMEOUT_MS } from "./llm.js";
import { writeJson } from "./projects.js";
import { agentClips } from "./shorts-agent.js";

export const SHORTS_RUN_FILE = "shorts-suggest.json";

/** The run the project holds now (null: none yet). A run left "running" by a process that is gone is reported as interrupted. */
export class ShortsRuns {
  private readonly active = new Map<string, Promise<void>>();

  constructor(private readonly post: () => PostProduction) {}

  private file(sid: string): string {
    return path.join(this.post().store.dir(sid), SHORTS_RUN_FILE);
  }

  async latest(sid: string): Promise<ShortsRun | null> {
    const read = async (): Promise<ShortsRun | null> => {
      try {
        return JSON.parse(await readFile(this.file(sid), "utf8")) as ShortsRun;
      } catch {
        return null;
      }
    };
    const run = await read();
    if (run?.status !== "running" || this.active.has(sid)) return run;
    // not active now, yet the file says running: the run may have ended between the read and the check, so read once more before blaming a restart
    const again = await read();
    if (again?.status !== "running") return again;
    const lost: ShortsRun = { ...again, status: "failed", stage: null, endedAtMs: Date.now(), error: "interrupted", detail: null };
    await writeJson(this.file(sid), lost);
    return lost;
  }

  /** Starts a run, or returns the one that is active. Throws 404 for an unknown project; everything else is the run's own outcome. */
  async start(sid: string, params: ShortsRunParams): Promise<ShortsRun> {
    await this.post().store.require(sid);
    if (this.active.has(sid)) {
      const current = await this.latest(sid);
      if (current) return current;
    }
    const run: ShortsRun = { id: randomBytes(8).toString("hex"), status: "running", stage: "transcript", params, startedAtMs: Date.now(), endedAtMs: null, error: null, detail: null, result: null };
    // the run is marked active before anything is written, so a look at the project in between never takes it for lost
    const stored = writeJson(this.file(sid), run);
    const work = stored.then(() => {
      console.info(`shorts run ${run.id} of ${sid} started (model requested: ${params.llm})`);
      return this.execute(sid, run);
    }).catch(() => undefined).finally(() => this.active.delete(sid));
    this.active.set(sid, work);
    await stored;
    return run;
  }

  /** Resolves when no run is active (tests). */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active.values()]);
  }

  private async execute(sid: string, run: ShortsRun): Promise<void> {
    const save = (): Promise<void> => writeJson(this.file(sid), run).catch(() => undefined);
    try {
      run.result = await this.compute(sid, run.params, async (stage) => {
        run.stage = stage;
        await save();
      });
      run.status = "done";
    } catch (error) {
      run.status = "failed";
      if (error instanceof HttpError && error.code === "transcript_missing") run.error = "transcript_missing";
      else {
        run.error = "server_error";
        run.detail = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      }
    }
    run.stage = null;
    run.endedAtMs = Date.now();
    // outcome and failure class only: never transcript text, never a key
    console.info(`shorts run ${run.id} of ${sid} ${run.status} in ${run.endedAtMs - run.startedAtMs} ms (error: ${run.error ?? "none"}, model asked: ${run.result?.llmAsked ?? false}, model failure: ${run.result?.llmFailure ?? "none"}, proposals: ${run.result?.suggestions.length ?? 0})`);
    await save();
  }

  private async compute(sid: string, params: ShortsRunParams, stage: (name: string) => Promise<void>): Promise<ShortsRunResult> {
    const post = this.post();
    const dir = post.store.dir(sid);
    const project = await post.store.require(sid);
    const transcript = await transcriptOf(post, sid);
    const highlights = project.highlights.map((h) => ({ tMs: h.atMs }));
    // the language model assembles the shorts (one request, transcript text only): it is used whenever the host configured one, unless the request says otherwise; the rules answer when it does not
    const llm = createLlmClient(params.llm ? post.config.post.llm : null);
    // the model is shown, and may pick from, what the episode edit keeps: words inside a removed range stay out of its sight
    const edl = llm.enabled ? await readEdl(dir) : null;
    if (llm.enabled) await stage("model");
    const agent = llm.enabled
      ? await agentClips(llm, { words: edl ? transcript.words.filter((word) => !isRemoved(edl, (word.s + word.e) / 2)) : transcript.words, highlights, durationMs: project.durationMs, ...(edl ? { removed: edl.removed } : {}), count: params.count, timeoutMs: post.config.post.llm?.shortsTimeoutMs ?? DEFAULT_SHORTS_TIMEOUT_MS })
      : null;
    // no usable answer from the model: the rules cut the clips, as they always did, and the reason is in `llmFailure`
    const llmUsed = agent !== null && agent.failure === null;
    if (!llmUsed) await stage("rules");
    const suggestions = agent !== null && llmUsed ? agent.clips : suggestClips({ words: transcript.words, levels: await speakerLevels(project, dir), highlights, durationMs: project.durationMs, limit: params.limit }, { lang: languageOf(transcript) });
    return { suggestions, source: llmUsed ? "agent" : "rule", llmUsed, llmAvailable: post.config.post.llm !== null, llmAsked: llm.enabled, llmFailure: agent?.failure ?? null };
  }
}

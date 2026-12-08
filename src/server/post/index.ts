import { readdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { EMPTY_TRANSCRIPT, type ConformState } from "../../shared/project.js";
import type { Config } from "../config.js";
import { HttpError } from "../errors.js";
import type { Storage } from "../storage/index.js";
import { FasterWhisperEngine, type AsrEngine } from "./asr.js";
import { conformHandler, proxiesHandler } from "./conform.js";
import { estimateConformMs } from "../../shared/render-estimate.js";
import { cpuCapacity } from "./memory.js";
import { JobRunner, type JobHandler } from "./jobs.js";
import { ProjectStore } from "./projects.js";
import { thumbnailHandler } from "./thumbnail.js";
import { thumbnailPreviewsHandler } from "./thumbnail-previews.js";
import { renderHandler } from "./render.js";
import { cutPreviewHandler } from "./render-audio.js";
import { shortPreviewHandler } from "./short-preview.js";
import { studioRenderHandler } from "./studio-render.js";
import { ShortsProposals } from "./shorts-proposals.js";
import { ShortsRuns } from "./shorts-suggest.js";
import { transcribeHandler } from "./transcribe.js";

/** Everything post-production owns: the project store and the job queue with its handlers. */
export class PostProduction {
  readonly store: ProjectStore;
  readonly jobs: JobRunner;
  readonly asr: AsrEngine;
  /** The "Suggest shorts" runs: server-side, one per project, stored next to it. */
  readonly shorts = new ShortsRuns(() => this);
  /** The proposals the Shorts step shows: made by the rules when the transcript is written, no model involved. */
  readonly proposals = new ShortsProposals(() => this);
  /** Resolves when persisted jobs are loaded and the ones a crash interrupted are recovered. */
  readonly ready: Promise<void>;

  constructor(
    readonly config: Config,
    readonly storage: Storage,
    asr?: AsrEngine,
  ) {
    this.store = new ProjectStore(config, storage);
    this.asr = asr ?? new FasterWhisperEngine(config);
    // the CPUs this process may run on (a container's cpuset, `taskset`), then its CPU quota
    const count = cpuCapacity(availableParallelism());
    const handlers: Record<string, JobHandler> = {
      conform: this.thenPrepare(conformHandler({ config, store: this.store, cpus: count })),
      proxies: proxiesHandler({ config, store: this.store, cpus: count }),
      thumbnail: thumbnailHandler({ config, store: this.store }),
      "thumbnail-previews": thumbnailPreviewsHandler({ config, store: this.store }),
      render: renderHandler({ config, store: this.store }),
      "cut-preview": cutPreviewHandler({ config, store: this.store }),
      "short-preview": shortPreviewHandler({ config, store: this.store }),
      "short-studio-render": studioRenderHandler({ config, store: this.store }),
      transcribe: this.withProposals(transcribeHandler({ config, store: this.store, engine: this.asr, cpus: count })),
    };
    this.jobs = new JobRunner(config.post, handlers, count);
    this.jobs.settleFailure = (job) => this.writeFailure(job.sid, job.kind, job.error ?? `${job.kind} failed`);
    this.ready = this.jobs.init().then(() => this.reconcileStages());
  }

  /** The stage of project.json each preparation job writes (the page reads the stage, not the job). */
  private static readonly STAGE_OF: Readonly<Record<string, "conform" | "proxies" | "transcript">> = { conform: "conform", proxies: "proxies", transcribe: "transcript" };

  /**
   * A preparation job that failed leaves its stage "failed" with the reason, also when the handler could not write it (the disk was full for
   * a moment) and when a restart gave up on the job: before this, the stage then said "running" for ever and the page waited for nothing.
   */
  private async writeFailure(sid: string, kind: string, message: string): Promise<void> {
    const stage = PostProduction.STAGE_OF[kind];
    if (!stage) return;
    const error = message.slice(0, 300);
    await this.store.update(sid, (project) => {
      if (project[stage]?.status !== "running") return;
      const failed: ConformState = { status: "failed", atMs: Date.now(), error, wallMs: null };
      if (stage === "transcript") project.transcript = { ...EMPTY_TRANSCRIPT, status: "failed", atMs: Date.now(), error };
      else project[stage] = failed;
    });
  }

  /** After a start: a stage that says "running" while no job of it is queued or running was cut off by the restart (its job was lost). */
  private async reconcileStages(): Promise<void> {
    const sids = await readdir(this.config.post.dir).catch(() => [] as string[]);
    for (const sid of sids) {
      const project = await this.store.get(sid).catch(() => null);
      if (!project) continue;
      const active = new Set(this.jobs.list(sid).filter((job) => job.status === "queued" || job.status === "running").map((job) => job.kind));
      for (const [kind, stage] of Object.entries(PostProduction.STAGE_OF)) {
        if (project[stage]?.status !== "running" || active.has(kind)) continue;
        await this.writeFailure(sid, kind, "interrupted: the server restarted while this step ran").catch((error: unknown) => console.error(`project ${sid}: the interrupted ${kind} could not be marked failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
  }

  /**
   * The preparation of an ended session, started by the server (`POST_AUTO_PREPARE`, S-1160): once no track of the session is pending, the
   * project is made and its audio stage queued with `chain`, which goes on to the transcript (in `POST_TRANSCRIPT_LANG`) and the video
   * proxies. Called after every remux of a track of an ended session, and when a project is made or read, so a restart between the last
   * remux and this call loses nothing. A project stopped between the stages (audio done, no transcript ever started) gets its transcript.
   * A stage that failed, or a preparation a person canceled, is left alone: it waits for the person.
   */
  async autoPrepare(sid: string): Promise<void> {
    if (!this.config.post.autoPrepare) return;
    // one at a time per session: a remux and a page asking at once must not make the project or queue its preparation twice
    const running = this.preparing.get(sid);
    if (running) return running;
    const attempt = this.prepareOnce(sid).finally(() => this.preparing.delete(sid));
    this.preparing.set(sid, attempt);
    return attempt;
  }

  private readonly preparing = new Map<string, Promise<void>>();

  private async prepareOnce(sid: string): Promise<void> {
    await this.ready;
    const project = await this.store.create(sid).catch((error: unknown) => {
      // tracks still uploading or remuxing, or nothing usable: the next remux (or the page) asks again
      if (error instanceof HttpError && error.status === 409) return null;
      throw error;
    });
    if (!project || project.sources.length === 0) return;
    const jobs = this.jobs.list(sid);
    if (jobs.some((job) => job.status === "queued" || job.status === "running")) return;
    const lang = this.config.post.transcriptLang;
    if (project.conform.status === "none" && project.transcript.status === "none") {
      // any earlier audio stage, a canceled one too, means it was started before: a cancel stays a cancel
      if (jobs.some((job) => job.kind === "conform")) return;
      await this.jobs.enqueue(sid, "conform", { chain: true, lang }, estimateConformMs(project.durationMs));
      console.info(JSON.stringify({ event: "prepare_auto", sid, stage: "conform", sources: project.sources.length, durationMs: project.durationMs }));
      return;
    }
    // the audio is ready but no transcript was ever started (a restart or a full disk at the hand-over, or the page closed before it under the
    // old page-driven chain): the server starts it
    if (project.conform.status !== "done" || project.transcript.status !== "none" || !project.sources.some((source) => source.audio !== null)) return;
    if (jobs.some((job) => job.kind === "transcribe")) return;
    await this.jobs.enqueue(sid, "transcribe", { lang });
    console.info(JSON.stringify({ event: "prepare_auto", sid, stage: "transcribe", durationMs: project.durationMs }));
  }

  /**
   * The steps after the audio stage, queued by the server: the video proxies (beside the transcript, never in its way) and, for a preparation
   * (`chain`), the transcript in the language asked for, unless one is done. A queue refusal (a full disk) leaves the step for the person.
   */
  private thenPrepare(handler: JobHandler): JobHandler {
    return async (ctx, job) => {
      const result = await handler(ctx, job);
      const project = await this.store.require(job.sid);
      const next: { kind: string; params: Record<string, unknown> }[] = [];
      if (project.sources.some((source) => source.hasVideo)) next.push({ kind: "proxies", params: {} });
      if (job.params.chain === true && project.transcript.status !== "done" && project.sources.some((source) => source.audio !== null)) next.push({ kind: "transcribe", params: { lang: typeof job.params.lang === "string" ? job.params.lang : this.config.post.transcriptLang } });
      for (const step of next) {
        await this.jobs.enqueue(job.sid, step.kind, step.params).catch((error: unknown) => console.error(`project ${job.sid}: ${step.kind} not queued after the audio stage: ${error instanceof Error ? error.message : String(error)}`));
      }
      return result;
    };
  }

  /** After a transcript is written the rules propose 2 or 3 shorts at once (pure computation, no model), so the Shorts step opens with cards. */
  private withProposals(handler: JobHandler): JobHandler {
    return async (ctx, job) => {
      const result = await handler(ctx, job);
      await this.proposals.refresh(job.sid).catch((error: unknown) => console.warn(`shorts proposals of ${job.sid} not made: ${error instanceof Error ? error.message : String(error)}`));
      return result;
    };
  }

  async idle(): Promise<void> {
    await this.ready;
    await this.jobs.idle();
    await this.shorts.idle();
  }

  async close(): Promise<void> {
    await this.ready.catch(() => undefined);
    await this.jobs.close();
  }
}

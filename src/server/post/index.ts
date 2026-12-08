import { readdir } from "node:fs/promises";
import { cpus as hostCpus } from "node:os";
import { EMPTY_TRANSCRIPT, type JobRecord } from "../../shared/project.js";
import type { Config } from "../config.js";
import type { Storage } from "../storage/index.js";
import { FasterWhisperEngine, type AsrEngine } from "./asr.js";
import { conformHandler } from "./conform.js";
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
    const count = cpuCapacity(hostCpus().length);
    const handlers: Record<string, JobHandler> = {
      conform: conformHandler({ config, store: this.store, cpus: count }),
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

  /** The stage of project.json a preparation job writes (the page reads the stage, not the job). */
  private static readonly STAGE_OF: Readonly<Record<string, "conform" | "transcript">> = { conform: "conform", transcribe: "transcript" };

  /**
   * A preparation job that failed leaves its stage "failed" with the reason, also when the handler could not write it (the disk was full for
   * a moment) and when a restart gave up on the job: before this, the stage then said "running" for ever and the page waited for nothing.
   */
  private async writeFailure(sid: string, kind: string, message: string): Promise<void> {
    const stage = PostProduction.STAGE_OF[kind];
    if (!stage) return;
    const error = message.slice(0, 300);
    await this.store.update(sid, (project) => {
      if (project[stage].status !== "running") return;
      if (stage === "transcript") project.transcript = { ...EMPTY_TRANSCRIPT, status: "failed", atMs: Date.now(), error };
      else project.conform = { status: "failed", atMs: Date.now(), error, wallMs: null };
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
        if (project[stage].status !== "running" || active.has(kind)) continue;
        await this.writeFailure(sid, kind, "interrupted: the server restarted while this step ran").catch((error: unknown) => console.error(`project ${sid}: the interrupted ${kind} could not be marked failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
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

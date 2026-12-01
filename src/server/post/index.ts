import { cpus as hostCpus } from "node:os";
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
    this.ready = this.jobs.init();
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

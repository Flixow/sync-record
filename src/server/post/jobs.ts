import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JobRecord, JobTiming } from "../../shared/project.js";
import type { PostConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { CanceledError, type ToolContext } from "./exec.js";
import { Calibration } from "./calibration.js";

export interface JobContext extends ToolContext {
  threads: number;
  /** Reports progress (0..1) and optionally the name of the current stage. */
  progress(fraction: number, stage?: string): void;
}

export type JobHandler = (ctx: JobContext, job: JobRecord) => Promise<Record<string, unknown> | void>;

/** Free bytes on the filesystem holding `dir` (which must exist). */
export async function freeBytes(dir: string): Promise<number> {
  const info = await statfs(dir);
  return info.bavail * info.bsize;
}

/** True when the process with this id belongs to the given job (it carries SYNCRECORD_JOB=<id> in its environment). */
async function belongsToJob(pid: number, jobId: string): Promise<boolean> {
  try {
    const environ = await readFile(`/proc/${pid}/environ`);
    return environ.toString("utf8").split("\0").includes(`SYNCRECORD_JOB=${jobId}`);
  } catch {
    return false;
  }
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  await writeFile(temp, JSON.stringify(value));
  await rename(temp, file);
}

interface Running {
  controller: AbortController;
  done: Promise<void>;
}

const MAX_ATTEMPTS = 3;

/** A failure with a reason class the page can word (`JobRecord.reason`): a machine-readable word that stays the same while the message changes. */
export class JobFailure extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}
/** What the queue shows while a job waits for a take to end. */
export const HOLD_STAGE = "waiting for the take to end";
/** Kinds that compete with a live call for the CPU. `cut-preview` (an audio-only cut) is light and runs during a take. */
export const HEAVY_KINDS: Readonly<Record<string, true>> = { conform: true, proxies: true, transcribe: true, render: true, "short-preview": true, "short-studio-render": true, thumbnail: true, "thumbnail-previews": true };
/**
 * Kinds that run in a lane of their own, one at a time, beside the `POST_CONCURRENCY` jobs and at a lower CPU priority: the video proxies of a
 * preparation run while its transcript is made instead of before it (S-1160), and nobody waits for them to read or hear the episode.
 */
export const BACKGROUND_KINDS: Readonly<Record<string, true>> = { proxies: true };

/** Which job goes first when several wait: what a person is waiting for in the Shorts step (a render, a preview, the editing copies) before the transcript of another episode, before thumbnails. */
const KIND_PRIORITY: Readonly<Record<string, number>> = { render: 0, "short-studio-render": 0, "short-preview": 0, conform: 0, "cut-preview": 0, transcribe: 1, proxies: 2, thumbnail: 2, "thumbnail-previews": 2 };
/** A waiting job moves up one priority step for every AGING_STEP_MS it waits, so nothing waits for ever behind newer work. */
const AGING_STEP_MS = 120_000;
/** Expected duration of the kinds that have no estimate from their parameters, ms (used for the "starts in" of a queued job behind them). */
const FALLBACK_ESTIMATE_MS: Readonly<Record<string, number>> = { "cut-preview": 10_000, "short-preview": 15_000, thumbnail: 8000, "thumbnail-previews": 20_000 };

/** Order of the waiting jobs: effective priority (kind priority less the steps it has aged), then the time it was queued. */
export function queueOrder(jobs: JobRecord[], now: number): JobRecord[] {
  const rank = (job: JobRecord): number => Math.max(0, (KIND_PRIORITY[job.kind] ?? 1) - Math.floor((now - job.createdAtMs) / AGING_STEP_MS));
  return [...jobs].sort((a, b) => rank(a) - rank(b) || a.createdAtMs - b.createdAtMs);
}

/**
 * Persistent job queue. Every job is a JSON file next to its project; a collector that is killed and
 * restarted finds the jobs that were running, removes the child process they left behind and queues them
 * again (handlers are idempotent) or, after too many attempts, marks them failed with the reason.
 */
export class JobRunner {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly running = new Map<string, Running>();
  private readonly lastWrite = new Map<string, number>();
  private readonly writes = new Map<string, Promise<void>>();
  private closed = false;
  /** Threads a heavy job is given: the setting, else the cores up to four. */
  readonly threads: number;
  /** Called once when a job ends as failed (the telemetry hook). */
  onFailed: ((job: JobRecord) => void) | null = null;
  /** Called once when a job ends as done (the telemetry hook). */
  onDone: ((job: JobRecord) => void) | null = null;
  /**
   * Awaited whenever a job ends as failed, before the failure is stored: by a handler's error and by a restart that gives up on a job that
   * was interrupted too often. The owner writes the failure where the page reads the stage (project.json), so a stage never stays
   * "running" for a job that is over.
   */
  settleFailure: ((job: JobRecord) => Promise<void>) | null = null;
  /** What this server measured of its own renders: the estimate of a render is multiplied by it. */
  readonly calibration: Calibration;
  private readonly listeners = new Map<string, Set<(jobs: JobRecord[]) => void>>();
  private readonly notifyTimers = new Map<string, NodeJS.Timeout>();
  /**
   * While this returns true, queued jobs of the heavy kinds stay queued (stage `HOLD_STAGE`); jobs already running and the light
   * kinds are untouched. The owner calls `pump()` after the answer changes. Null: never hold.
   */
  holdHeavy: (() => boolean) | null = null;

  constructor(
    private readonly config: PostConfig,
    private readonly handlers: Record<string, JobHandler>,
    private readonly cpus: number,
  ) {
    this.calibration = new Calibration(path.join(config.dir, "render-calibration.json"));
    this.threads = config.threads > 0 ? config.threads : Math.max(1, Math.min(4, cpus));
  }

  private file(job: Pick<JobRecord, "sid" | "id">): string {
    return path.join(this.config.dir, job.sid, "jobs", `${job.id}.json`);
  }

  /** Loads persisted jobs and recovers the ones a crashed process left running. */
  async init(): Promise<void> {
    await mkdir(this.config.dir, { recursive: true });
    await this.calibration.load();
    const sessions = await readdir(this.config.dir).catch(() => [] as string[]);
    for (const sid of sessions) {
      const files = await readdir(path.join(this.config.dir, sid, "jobs")).catch(() => [] as string[]);
      for (const name of files) {
        if (!name.endsWith(".json")) continue;
        try {
          const job = JSON.parse(await readFile(path.join(this.config.dir, sid, "jobs", name), "utf8")) as JobRecord;
          this.jobs.set(job.id, job);
        } catch {
          // a half written file is ignored; the writes are atomic, so this means a foreign file
        }
      }
    }
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      if (job.pid !== null && (await belongsToJob(job.pid, job.id))) {
        try {
          process.kill(-job.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      job.pid = null;
      if (job.attempts >= MAX_ATTEMPTS) {
        job.status = "failed";
        job.error = `interrupted by a restart of the collector ${job.attempts} times`;
        job.endedAtMs = Date.now();
        await this.settle(job);
      } else {
        job.status = "queued";
        job.stage = "resumed after a restart";
        job.progress = 0;
      }
      await this.persist(job);
    }
    this.pump();
  }

  /** The jobs of a project, newest first, each with its `timing` (computed now, never stored). */
  list(sid: string): JobRecord[] {
    const now = Date.now();
    const timings = this.timings(now);
    return [...this.jobs.values()]
      .filter((job) => job.sid === sid)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .map((job) => {
        const timing = timings.get(job.id);
        return timing ? { ...job, timing } : job;
      });
  }

  /** Calls `listener` with the jobs of the project on every change of one of them (at most about twice a second while a job reports progress). Returns the function that stops it. */
  subscribe(sid: string, listener: (jobs: JobRecord[]) => void): () => void {
    const set = this.listeners.get(sid) ?? new Set();
    set.add(listener);
    this.listeners.set(sid, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(sid);
    };
  }

  private changed(sid: string, immediate = false): void {
    if (!this.listeners.has(sid)) return;
    if (this.notifyTimers.has(sid)) {
      if (!immediate) return;
      clearTimeout(this.notifyTimers.get(sid));
    }
    const fire = (): void => {
      this.notifyTimers.delete(sid);
      const jobs = this.list(sid).slice(0, 30);
      for (const listener of this.listeners.get(sid) ?? []) listener(jobs);
    };
    if (immediate) return void fire();
    this.notifyTimers.set(sid, setTimeout(fire, 500));
  }

  /** Expected whole duration of a job, ms, with the calibration of this server for a render; null when the kind has no estimate. */
  private estimateOf(job: JobRecord): number | null {
    const base = job.estimateMs ?? FALLBACK_ESTIMATE_MS[job.kind];
    if (base === undefined) return null;
    return job.kind === "render" ? Math.round(base * this.calibration.value()) : base;
  }

  /** Time left of a running job. A render is judged by the speed of its encode so far, the rest by their progress; before there is a basis, by the estimate. */
  private remainingOf(job: JobRecord, now: number): number | null {
    const estimate = this.estimateOf(job);
    const elapsed = now - (job.startedAtMs ?? now);
    const stageElapsed = now - (job.stageStartedAtMs ?? now);
    if (job.kind === "render" && job.stage === "encode") {
      const fraction = (job.progress - 0.1) / 0.88;
      if (fraction >= 0.1 && stageElapsed >= 2000) return Math.round((stageElapsed * (1 - fraction)) / fraction + 1000);
    } else if (job.kind !== "render" && job.progress >= 0.05 && elapsed >= 3000) {
      return Math.round((elapsed * (1 - job.progress)) / job.progress);
    }
    return estimate === null ? null : Math.max(1000, estimate - elapsed);
  }

  /** Timing of every running or waiting job: time left, when a waiting one starts, how many are ahead of it. */
  private timings(now: number): Map<string, JobTiming> {
    const out = new Map<string, JobTiming>();
    const running = [...this.jobs.values()].filter((job) => job.status === "running");
    const waiting = queueOrder([...this.jobs.values()].filter((job) => job.status === "queued"), now);
    for (const job of running) out.set(job.id, { remainingMs: this.remainingOf(job, now), startsInMs: null, queueAhead: 0 });
    // the slots free up one by one: with POST_CONCURRENCY 1 a waiting job starts after everything ahead of it has finished
    const slots = Math.max(1, this.config.concurrency);
    const frees = running.map((job) => this.remainingOf(job, now)).sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
    let known = true;
    const clock: number[] = Array.from({ length: slots }, (_, i) => {
      const left = frees[i];
      if (left === null && i < frees.length) known = false;
      return i < frees.length ? (left ?? 0) : 0;
    });
    let ahead = running.length;
    for (const job of waiting) {
      const heldByTake = job.stage === HOLD_STAGE;
      const estimate = this.estimateOf(job);
      const slot = clock.indexOf(Math.min(...clock));
      const start = (clock[slot] as number);
      out.set(job.id, { remainingMs: estimate, startsInMs: known && !heldByTake ? start : null, queueAhead: ahead });
      if (estimate === null || heldByTake) known = false;
      clock[slot] = start + (estimate ?? 0);
      ahead += 1;
    }
    return out;
  }

  get(sid: string, id: string): JobRecord | null {
    const job = this.jobs.get(id);
    return job && job.sid === sid ? job : null;
  }

  /** Queues a job. An identical queued or running job is returned instead of a duplicate. */
  async enqueue(sid: string, kind: string, params: Record<string, unknown> = {}, estimateMs?: number): Promise<JobRecord> {
    if (!this.handlers[kind]) throw new HttpError(400, "unknown_job_kind", { kind });
    const key = JSON.stringify(params);
    for (const job of this.jobs.values()) {
      if (job.sid === sid && job.kind === kind && (job.status === "queued" || job.status === "running") && JSON.stringify(job.params) === key) return job;
    }
    await this.preflight();
    const job: JobRecord = {
      id: randomBytes(8).toString("hex"),
      sid,
      kind,
      params,
      status: "queued",
      progress: 0,
      stage: null,
      error: null,
      attempts: 0,
      pid: null,
      createdAtMs: Date.now(),
      startedAtMs: null,
      endedAtMs: null,
      result: null,
      ...(estimateMs === undefined ? {} : { estimateMs }),
    };
    this.jobs.set(job.id, job);
    await this.persist(job);
    this.pump();
    this.changed(sid, true);
    return job;
  }

  /** Throws 507 when the disk is too full to start a heavy job. */
  async preflight(): Promise<void> {
    await mkdir(this.config.dir, { recursive: true });
    const free = await freeBytes(this.config.dir);
    if (free < this.config.minFreeBytes) throw new HttpError(507, "disk_low", { freeBytes: free, requiredBytes: this.config.minFreeBytes });
  }

  async cancel(sid: string, id: string): Promise<JobRecord> {
    const job = this.get(sid, id);
    if (!job) throw new HttpError(404, "job_not_found");
    if (job.status === "queued") {
      job.status = "canceled";
      job.endedAtMs = Date.now();
      await this.persist(job);
      this.changed(sid, true);
    } else if (job.status === "running") {
      this.running.get(id)?.controller.abort();
      await this.running.get(id)?.done;
    }
    return job;
  }

  /** Resolves when nothing is queued or running. */
  async idle(): Promise<void> {
    while (this.running.size > 0 || [...this.jobs.values()].some((job) => job.status === "queued")) {
      await Promise.all([...this.running.values()].map((entry) => entry.done));
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (this.closed) return;
    }
  }

  /** Stops accepting work and ends the running children. Jobs stay `running` on disk only if the process is killed, not on a clean close. */
  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.running.values()) entry.controller.abort();
    await Promise.all([...this.running.values()].map((entry) => entry.done));
  }

  /** Starts what may start: called when a job is queued or ends, and by the owner of `holdHeavy` when the hold may have changed. */
  pump(): void {
    if (this.closed) return;
    const held = this.holdHeavy?.() ?? false;
    const queued = queueOrder([...this.jobs.values()].filter((job) => job.status === "queued"), Date.now());
    const startable: JobRecord[] = [];
    for (const job of queued) {
      if (held && Object.hasOwn(HEAVY_KINDS, job.kind)) {
        if (job.stage !== HOLD_STAGE) {
          job.stage = HOLD_STAGE;
          void this.persist(job);
        }
        continue;
      }
      if (job.stage === HOLD_STAGE) {
        job.stage = null; // released: the text must not outlive the hold
        void this.persist(job);
      }
      startable.push(job);
    }
    const background = (job: JobRecord): boolean => Object.hasOwn(BACKGROUND_KINDS, job.kind);
    const running = [...this.running.keys()].map((id) => this.jobs.get(id)).filter((job): job is JobRecord => job !== undefined);
    let main = running.filter((job) => !background(job)).length;
    let side = running.length - main;
    for (const next of startable) {
      if (background(next)) {
        if (side >= 1) continue;
        side += 1;
      } else {
        if (main >= this.config.concurrency) continue;
        main += 1;
      }
      this.start(next);
    }
  }

  private start(job: JobRecord): void {
    const handler = this.handlers[job.kind];
    const controller = new AbortController();
    job.status = "running";
    job.attempts += 1;
    job.startedAtMs = Date.now();
    job.stageStartedAtMs = null;
    job.stageMs = {};
    job.error = null;
    delete job.reason;
    const ctx: JobContext = {
      jobId: job.id,
      signal: controller.signal,
      nice: Object.hasOwn(BACKGROUND_KINDS, job.kind) ? Math.min(19, this.config.nice + 5) : this.config.nice,
      threads: this.threads,
      onPid: (pid) => {
        job.pid = pid;
        void this.persist(job);
      },
      progress: (fraction, stage) => {
        job.progress = Math.max(0, Math.min(1, fraction));
        const now = Date.now();
        if (stage !== undefined && stage !== job.stage) {
          this.endStage(job, now);
          job.stage = stage;
          job.stageStartedAtMs = now;
        }
        if (now - (this.lastWrite.get(job.id) ?? 0) > 2000) void this.persist(job);
        this.changed(job.sid);
      },
    };
    const done = (async () => {
      await this.persist(job);
      logLine({ event: "job_start", job: job.id, sid: job.sid, kind: job.kind, attempt: job.attempts, waitedMs: (job.startedAtMs ?? Date.now()) - job.createdAtMs, nice: ctx.nice, threads: ctx.threads });
      try {
        await this.preflight();
        if (!handler) throw new Error(`no handler for ${job.kind}`);
        const result = await handler(ctx, job);
        job.status = "done";
        job.progress = 1;
        job.result = result ?? null;
        this.endStage(job, Date.now());
        if (job.kind === "render" && job.estimateMs !== undefined && job.startedAtMs !== null) await this.calibration.add((Date.now() - job.startedAtMs) / job.estimateMs).catch(() => undefined);
        this.onDone?.(job);
      } catch (error) {
        if (this.closed && (error instanceof CanceledError || controller.signal.aborted)) {
          // A clean shutdown pauses the job: the next start runs it again.
          job.status = "queued";
          job.stage = "paused for shutdown";
          job.attempts = Math.max(0, job.attempts - 1);
          job.progress = 0;
        } else if (error instanceof CanceledError || controller.signal.aborted) {
          job.status = "canceled";
        } else {
          job.status = "failed";
          this.endStage(job, Date.now());
          job.error = error instanceof Error ? error.message.slice(0, 500) : "job failed";
          if (error instanceof JobFailure) job.reason = error.reason;
          await this.settle(job);
          this.onFailed?.(job);
        }
      }
      job.pid = null;
      if (job.status !== "queued") job.endedAtMs = Date.now();
      logLine({ event: "job_end", job: job.id, sid: job.sid, kind: job.kind, status: job.status, wallMs: Date.now() - (job.startedAtMs ?? Date.now()), stageMs: job.stageMs, ...(job.error ? { error: job.error.slice(0, 200) } : {}) });
      await this.persist(job);
    })().finally(() => {
      this.running.delete(job.id);
      this.pump();
      this.changed(job.sid, true);
    });
    this.running.set(job.id, { controller, done });
  }

  /** Runs `settleFailure`; its own failure is logged and never hides the job's. */
  private async settle(job: JobRecord): Promise<void> {
    try {
      await this.settleFailure?.(job);
    } catch (error) {
      console.error(`job ${job.id} (${job.kind}) of ${job.sid}: the failure could not be written to the project: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Adds the time of the stage that ends now to `stageMs`. */
  private endStage(job: JobRecord, now: number): void {
    if (job.stage === null || job.stageStartedAtMs === null || job.stageStartedAtMs === undefined) return;
    job.stageMs = { ...job.stageMs, [job.stage]: (job.stageMs?.[job.stage] ?? 0) + (now - job.stageStartedAtMs) };
    job.stageStartedAtMs = null;
  }

  /** Writes are chained per job so an older progress write can never land after the final state. */
  private persist(job: JobRecord): Promise<void> {
    this.lastWrite.set(job.id, Date.now());
    const snapshot = JSON.stringify(job);
    const write = (): Promise<void> => atomicJson(this.file(job), JSON.parse(snapshot) as unknown).catch(() => undefined);
    const next = (this.writes.get(job.id) ?? Promise.resolve()).then(write);
    this.writes.set(job.id, next);
    return next;
  }
}

/** One JSON line on stdout per event (job start and end, slow requests, a stalled event loop): the container log keeps it with its timestamp. */
export function logLine(fields: Record<string, unknown>): void {
  console.info(JSON.stringify({ at: new Date().toISOString(), ...fields }));
}

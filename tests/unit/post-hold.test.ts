import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JobRecord } from "../../src/shared/project.js";
import { HOLD_STAGE, JobRunner, type JobHandler } from "../../src/server/post/jobs.js";
import { createSession, route, api, startServer, testConfig, type TestServer } from "./helpers.js";

/** A handler that finishes when the test says so. */
function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler: JobHandler = async () => {
    await opened;
  };
  return { handler, release };
}

async function runner(handlers: Record<string, JobHandler>) {
  const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-hold-"));
  const config = testConfig(dir, { POST_MIN_FREE_GB: "0", POST_CONCURRENCY: "4" });
  return new JobRunner(config.post, handlers, 4);
}

const statusOf = (jobs: JobRunner, job: JobRecord): string => jobs.get(job.sid, job.id)?.status ?? "gone";

describe("holding heavy post-production jobs while a take runs", () => {
  it("keeps heavy jobs queued with a stage text, lets light ones and running ones go on, and releases when the hold ends", async () => {
    const running = gate();
    const conform = gate();
    const light = gate();
    const jobs = await runner({ transcribe: running.handler, conform: conform.handler, "cut-preview": light.handler });
    let held = false;
    jobs.holdHeavy = () => held;

    const early = await jobs.enqueue("s1", "transcribe"); // starts before the take
    expect(statusOf(jobs, early)).toBe("running");
    held = true; // a take starts
    const heavy = await jobs.enqueue("s1", "conform");
    const quick = await jobs.enqueue("s1", "cut-preview");

    expect(statusOf(jobs, heavy)).toBe("queued");
    expect(jobs.get("s1", heavy.id)?.stage).toBe(HOLD_STAGE);
    expect(statusOf(jobs, quick)).toBe("running");
    expect(statusOf(jobs, early)).toBe("running"); // a running job is never touched
    expect(early.stage).toBeNull();

    held = false; // the last take ended
    jobs.pump();
    expect(statusOf(jobs, heavy)).toBe("running");
    expect(jobs.get("s1", heavy.id)?.stage).toBeNull(); // the waiting text does not outlive the hold

    running.release();
    conform.release();
    light.release();
    await jobs.idle();
    expect([early, heavy, quick].map((job) => statusOf(jobs, job))).toEqual(["done", "done", "done"]);
    await jobs.close();
  });

  it("holds every heavy kind and nothing else", async () => {
    const seen: string[] = [];
    let lightRan!: () => void;
    const lightStarted = new Promise<void>((resolve) => {
      lightRan = resolve;
    });
    const record: JobHandler = async (_ctx, job) => {
      seen.push(job.kind);
      if (job.kind === "cut-preview") lightRan();
    };
    const kinds = ["conform", "transcribe", "render", "short-preview", "thumbnail", "thumbnail-previews", "cut-preview"];
    const jobs = await runner(Object.fromEntries(kinds.map((kind) => [kind, record])));
    jobs.holdHeavy = () => true;
    const queued: JobRecord[] = [];
    for (const kind of kinds) queued.push(await jobs.enqueue("s1", kind));
    await lightStarted;
    expect(seen).toEqual(["cut-preview"]);
    expect(queued.filter((job) => job.kind !== "cut-preview").every((job) => statusOf(jobs, job) === "queued" && jobs.get("s1", job.id)?.stage === HOLD_STAGE)).toBe(true);

    jobs.holdHeavy = () => false;
    jobs.pump();
    await jobs.idle();
    expect([...seen].sort()).toEqual([...kinds].sort());
    await jobs.close();
  });

  it("does not hold when nothing says to", async () => {
    const jobs = await runner({ conform: async () => undefined });
    const job = await jobs.enqueue("s1", "conform");
    await jobs.idle();
    expect(statusOf(jobs, job)).toBe("done");
    await jobs.close();
  });
});

describe("the hold, wired to the collector", () => {
  let server: TestServer;
  afterEach(async () => {
    await server.close();
  });

  // The handlers are the real ones; with no project behind the session a released job ends `failed`, which is all the test needs: it left the queue.
  const enqueue = (sid: string) => server.app.post.jobs.enqueue(sid, "conform");

  it("holds a conform queued during a take, releases it when the take is stopped", async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0" });
    const host = await createSession(server);
    await api(server, "POST", route(host.sessionId, "/take/start"), { token: host.participantToken, json: {} });
    const job = await enqueue(host.sessionId);
    expect(server.app.post.jobs.get(host.sessionId, job.id)).toMatchObject({ status: "queued", stage: HOLD_STAGE });

    await api(server, "POST", route(host.sessionId, "/take/stop"), { token: host.participantToken, json: {} });
    await server.app.post.idle();
    expect(server.app.post.jobs.get(host.sessionId, job.id)?.status).not.toBe("queued");
  });

  it("is global: released only when the last running take of any session has ended, by a stop or by the end of its session", async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0" });
    const a = await createSession(server, "A");
    const b = await createSession(server, "B");
    await api(server, "POST", route(a.sessionId, "/take/start"), { token: a.participantToken, json: {} });
    await api(server, "POST", route(b.sessionId, "/take/start"), { token: b.participantToken, json: {} });
    const job = await enqueue(b.sessionId);
    expect(server.app.post.jobs.get(b.sessionId, job.id)?.status).toBe("queued");

    await api(server, "POST", route(a.sessionId, "/end"), { token: a.participantToken, json: {} });
    expect(server.app.post.jobs.get(b.sessionId, job.id)?.status).toBe("queued"); // B's take still runs: the hold is global, not per session
    await api(server, "POST", route(b.sessionId, "/end"), { token: b.participantToken, json: {} });
    await server.app.post.idle();
    expect(server.app.post.jobs.get(b.sessionId, job.id)?.status).not.toBe("queued");
  });

  it("is switched off by POST_HOLD_DURING_TAKE=off", async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_HOLD_DURING_TAKE: "off" });
    const host = await createSession(server);
    await api(server, "POST", route(host.sessionId, "/take/start"), { token: host.participantToken, json: {} });
    const job = await enqueue(host.sessionId);
    await server.app.post.idle();
    expect(server.app.post.jobs.get(host.sessionId, job.id)?.status).not.toBe("queued");
  });
});

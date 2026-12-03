// The time of a job (S4/S9/S12 of the Shorts step v2): the order of the queue, the remaining time and the start of a waiting job, the stage times
// the telemetry reports, the calibration of the estimate, the estimate from a render request, and the event stream of the jobs.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JobRecord } from "../../src/shared/project.js";
import { estimateRenderMs, roundEta } from "../../src/shared/render-estimate.js";
import { Calibration } from "../../src/server/post/calibration.js";
import { estimateJobMs } from "../../src/server/post/job-estimate.js";
import { doneJobEvent, failedJobEvent } from "../../src/server/post/job-telemetry.js";
import { JobRunner, queueOrder, type JobHandler } from "../../src/server/post/jobs.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, testConfig, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const record = (id: string, kind: string, createdAtMs: number): JobRecord => ({ id, sid: "s", kind, params: {}, status: "queued", progress: 0, stage: null, error: null, attempts: 0, pid: null, createdAtMs, startedAtMs: null, endedAtMs: null, result: null });

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}

describe("order of the queue", () => {
  it("puts what a person waits for in the Shorts step before thumbnails, and lets an old job catch up", () => {
    const now = 1_000_000;
    const order = (jobs: JobRecord[]) => queueOrder(jobs, now).map((job) => job.id);
    expect(order([record("thumb", "thumbnail-previews", now - 1000), record("render", "render", now - 500), record("transcribe", "transcribe", now - 800)])).toEqual(["render", "transcribe", "thumb"]);
    // five minutes of waiting is worth two steps: the thumbnails go first as the older of equals
    expect(order([record("render", "render", now - 1000), record("thumb", "thumbnail-previews", now - 300_000)])).toEqual(["thumb", "render"]);
    expect(order([record("a", "render", now - 1000), record("b", "render", now - 2000)])).toEqual(["b", "a"]);
  });
});

describe("timing of the jobs", () => {
  async function runner(handlers: Record<string, JobHandler>) {
    const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-timing-"));
    return new JobRunner(testConfig(dir, { POST_MIN_FREE_GB: "0", POST_CONCURRENCY: "1" }).post, handlers, 4);
  }

  it("says when a waiting render starts, counts the jobs ahead, and records the time of each stage", async () => {
    const first = gate();
    const handlers: Record<string, JobHandler> = {
      render: async (ctx, job) => {
        ctx.progress(0.01, "loudness");
        await new Promise((resolve) => setTimeout(resolve, 30));
        ctx.progress(0.1, "encode");
        if (job.params.hold === true) await first.opened;
      },
    };
    const jobs = await runner(handlers);
    const a = await jobs.enqueue("s1", "render", { hold: true }, 20_000);
    const b = await jobs.enqueue("s1", "render", { n: 2 }, 10_000);
    const c = await jobs.enqueue("s2", "render", { n: 3 }, 6000);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const listed = jobs.list("s1");
    const running = listed.find((job) => job.id === a.id) as JobRecord;
    const waiting = listed.find((job) => job.id === b.id) as JobRecord;
    expect(running.status).toBe("running");
    expect(running.timing?.queueAhead).toBe(0);
    // before the encode has a speed to judge by, the time left is the estimate less the time run
    expect(running.timing?.remainingMs).toBeGreaterThan(19_000);
    expect(waiting.timing).toMatchObject({ queueAhead: 1, remainingMs: 10_000 });
    expect(waiting.timing?.startsInMs).toBeGreaterThan(19_000);
    // another project's job waits behind both, and the page of that project sees how many are ahead
    const other = jobs.list("s2").find((job) => job.id === c.id) as JobRecord;
    expect(other.timing?.queueAhead).toBe(2);
    expect(other.timing?.startsInMs).toBeGreaterThan(29_000);
    expect(jobs.list("s1").every((job) => job.timing !== undefined)).toBe(true);
    first.release();
    await jobs.idle();
    const done = jobs.get("s1", a.id) as JobRecord;
    expect(done.status).toBe("done");
    expect(Object.keys(done.stageMs ?? {}).sort()).toEqual(["encode", "loudness"]);
    expect(done.stageMs?.loudness).toBeGreaterThanOrEqual(25);
    expect(jobs.list("s1").find((job) => job.id === a.id)?.timing).toBeUndefined();
  });

  it("judges the time left of an encode by its own speed", async () => {
    const release = gate();
    const jobs = await runner({
      render: async (ctx) => {
        ctx.progress(0.01, "loudness");
        ctx.progress(0.1, "encode");
        await new Promise((resolve) => setTimeout(resolve, 2100));
        ctx.progress(0.1 + 0.88 * 0.5, "encode");
        await release.opened;
      },
    });
    const job = await jobs.enqueue("s1", "render", {}, 200_000);
    await new Promise((resolve) => setTimeout(resolve, 2300));
    // half of the encode took 2.1 s, so the other half takes about as long (plus a second for writing the file)
    const left = jobs.list("s1").find((item) => item.id === job.id)?.timing?.remainingMs ?? 0;
    expect(left).toBeGreaterThan(2000);
    expect(left).toBeLessThan(4600);
    release.release();
    await jobs.idle();
  }, 15_000);
});

describe("estimate and calibration", () => {
  it("estimates a render from its length and effects, and follows the machine once it has measured a few", async () => {
    const plain = estimateRenderMs({ programMs: 45_000, excerpts: 1, video: true, pushIn: false, transitions: "cut", progressBar: false, endCard: false });
    expect(plain).toBe(30_000);
    expect(estimateRenderMs({ programMs: 45_000, excerpts: 1, video: true, pushIn: true, transitions: "cut", progressBar: false, endCard: false })).toBeGreaterThan(plain);
    expect(estimateRenderMs({ programMs: 45_000, excerpts: 3, video: true, pushIn: false, transitions: "crossfade", progressBar: false, endCard: false })).toBeGreaterThan(plain * 1.5);
    expect(estimateRenderMs({ programMs: 45_000, excerpts: 1, video: true, pushIn: false, transitions: "cut", progressBar: false, endCard: false }, 2)).toBe(60_000);
    const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-calibration-"));
    const calibration = new Calibration(path.join(dir, "c.json"));
    expect(calibration.value()).toBe(1);
    await calibration.add(2);
    await calibration.add(3);
    expect(calibration.value()).toBe(1); // too few measurements
    await calibration.add(2.5);
    expect(calibration.value()).toBe(2.5);
    const again = new Calibration(path.join(dir, "c.json"));
    await again.load();
    expect(again.value()).toBe(2.5);
  });

  it("reads the length of the program from the request: the range or the segments, less the cuts of the episode", () => {
    const none = { removed: [] };
    const plain = estimateJobMs("render", { preset: "shorts-1080x1920" }, 600_000, none);
    expect(plain).toBeUndefined(); // unknown preset
    const video = estimateJobMs("render", { preset: "youtube-1080p30", range: { s: 100_000, e: 145_000 } }, 600_000, none) as number;
    expect(video).toBe(estimateRenderMs({ programMs: 45_000, excerpts: 1, video: true, pushIn: false, transitions: "cut", progressBar: false, endCard: false }));
    const cut = estimateJobMs("render", { preset: "youtube-1080p30", range: { s: 100_000, e: 145_000 } }, 600_000, { removed: [{ s: 110_000, e: 120_000 }] }) as number;
    expect(cut).toBeLessThan(video);
    const compilation = estimateJobMs("render", { preset: "youtube-1080p30", segments: [{ s: 0, e: 15_000 }, { s: 60_000, e: 75_000 }], effects: { transitions: "crossfade" } }, 600_000, none) as number;
    expect(compilation).toBeGreaterThan(estimateJobMs("render", { preset: "youtube-1080p30", segments: [{ s: 0, e: 15_000 }, { s: 60_000, e: 75_000 }] }, 600_000, none) as number);
    expect(estimateJobMs("conform", {}, 420_000, none)).toBeGreaterThan(80_000);
    expect(estimateJobMs("transcribe", {}, 420_000, none)).toBeUndefined();
  });

  it("rounds the time to five seconds and says 'a few' under eight", () => {
    expect(roundEta(3000)).toEqual({ kind: "few" });
    expect(roundEta(7900)).toEqual({ kind: "few" });
    expect(roundEta(14_000)).toEqual({ kind: "about", seconds: 15 });
    expect(roundEta(41_000)).toEqual({ kind: "about", seconds: 40 });
  });
});

describe("telemetry of the jobs", () => {
  it("reports the stages and the kind of render with fixed words and no text of the recording", () => {
    const job = { ...record("j", "render", 1000), status: "done" as const, startedAtMs: 4000, endedAtMs: 31_000, estimateMs: 28_000, stageMs: { loudness: 1500.4, encode: 25_000 }, result: { keptMs: 45_040 }, params: { preset: "youtube-1080p30", segments: [{ s: 0, e: 1000 }, { s: 5000, e: 6000 }], captions: { style: "pop" }, effects: { hook: "A secret title", pushIn: true, transitions: "crossfade" } } };
    const event = doneJobEvent(job, 4, 3.14159);
    expect(event).toEqual({ kind: "render", wallMs: 27_000, waitMs: 3000, stageMs: { loudness: 1500, encode: 25_000 }, threads: 4, load1: 3.1, estimateMs: 28_000, programSec: 45, excerpts: 2, preset: "youtube-1080p30", effects: "hook+pushin+crossfade+cap-pop" });
    expect(JSON.stringify(event)).not.toContain("secret");
    expect(failedJobEvent({ ...record("j", "render", 1), status: "failed", stage: "encode", startedAtMs: 10, endedAtMs: 510, error: "ffmpeg exited with code 1: /srv/post/abc/file.mp4" })).toEqual({ kind: "render", stage: "encode", reason: "ffmpeg_exit_1", wallMs: 500 });
    expect(failedJobEvent({ ...record("j", "conform", 1), status: "failed", reason: "worker_absent", error: "no worker" }).reason).toBe("worker_absent");
  });
});

describe.runIf(hasFfmpeg())("event stream of the jobs", () => {
  let server: TestServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it("sends the jobs at once and again when one changes, and only to the host of the project", async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0" });
    const sid = "events-stream-0001";
    await makeSyntheticSession({ sessionId: sid, storageDir: server.dir, durationSec: 6, eventsMs: [2000], participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false }] });
    const url = `${server.base}/api/sessions/${sid}/project`;
    const host = issueToken(SECRET, { sid, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    expect((await api(server, "POST", `/api/sessions/${sid}/project`, { token: host })).status).toBe(201);
    const controller = new AbortController();
    const response = await fetch(`${url}/events`, { headers: { authorization: `Bearer ${host}` }, signal: controller.signal });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const read = async (): Promise<{ jobs: JobRecord[] }> => {
      const chunk = await reader.read();
      return JSON.parse(/^data: (.*)$/m.exec(new TextDecoder().decode(chunk.value))?.[1] ?? "{}") as { jobs: JobRecord[] };
    };
    expect((await read()).jobs).toEqual([]);
    await api(server, "POST", `/api/sessions/${sid}/project/jobs`, { token: host, json: { kind: "conform" } });
    const next = await read();
    expect(next.jobs[0]?.kind).toBe("conform");
    controller.abort();
    // a participant who is not the host gets nothing
    const guest = issueToken(SECRET, { sid, role: "participant", pid: "someone-else", host: false, exp: Date.now() + 60_000 });
    expect((await fetch(`${url}/events`, { headers: { authorization: `Bearer ${guest}` } })).status).toBe(403);
  }, 30_000);
});

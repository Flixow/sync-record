// ON DEMAND, skipped unless STUDIO_REAL_COMMAND is set (see studio-render-real.test.ts and README.md "The full edit with the real renderer"):
// what happens to a job when the REAL worker is absent, not prepared, refused the hand-off, busy, too slow, canceled or killed in the middle of
// a render. Each case ends in a stable reason class, leaves no export, no job directory and no process behind (the browser of a killed worker included).
// STUDIO_REAL_BUNDLE is the bundle the worker was prepared with (SYNCRECORD_BUNDLE_DIR); its lock file is how the test finds the worker's pid.

import { chmod, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobRecord } from "../../src/shared/project.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const COMMAND = process.env.STUDIO_REAL_COMMAND;
const BUNDLE = process.env.STUDIO_REAL_BUNDLE;
const SID = "studio-fail-0001";
const CLIP = { id: "clip-c1-fail", parentSid: SID, s: 5000, e: 11_000, preset: "vertical-1080p30", name: "Failure paths", hook: "Hook" };

/**
 * Pids of every process of a job: those that carry `SYNCRECORD_JOB=<id>` in their environment (the worker), and the headless browsers of its
 * render, which do not inherit that variable and run in a group of their own: they are found by the job's directory in `--user-data-dir`.
 */
async function processesOfJob(id: string): Promise<number[]> {
  const found: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const environ = await readFile(`/proc/${entry}/environ`, "utf8");
      if (environ.split("\0").includes(`SYNCRECORD_JOB=${id}`)) found.push(Number(entry));
      else if ((await readFile(`/proc/${entry}/cmdline`, "utf8")).includes(`${path.sep}studio${path.sep}${id}${path.sep}tmp${path.sep}puppeteer_dev_chrome_profile-`)) found.push(Number(entry));
    } catch {
      // gone, or not ours
    }
  }
  return found;
}

describe.runIf(Boolean(COMMAND) && Boolean(BUNDLE) && hasFfmpeg())("failure paths with the real worker (on demand)", () => {
  let server: TestServer;
  let token: string;
  let scratch: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const lock = (): string => `${BUNDLE}.lock`;
  const jobs = async (): Promise<JobRecord[]> => ((await api(server, "GET", url("/jobs"), { token })).body as { jobs: JobRecord[] }).jobs;
  const exportsCount = async (): Promise<number> => ((await api(server, "GET", url("/exports"), { token })).body as { exports: unknown[] }).exports.length;
  const order = async (): Promise<string> => {
    const queued = await api(server, "POST", url("/jobs"), { token, json: { kind: "short-studio-render", params: { clip: CLIP.id } } });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    return (queued.body as { id: string }).id;
  };
  const finished = async (id: string): Promise<JobRecord> => {
    await server.app.post.idle();
    return (await jobs()).find((job) => job.id === id) as JobRecord;
  };
  const waitFor = async (what: string, test: () => Promise<boolean> | boolean, ms = 120_000): Promise<void> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await test()) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  /** The render is on: the worker holds its lock and the job reports the worker's progress. */
  const rendering = async (id: string): Promise<number> => {
    await waitFor("the render to start", async () => existsSync(lock()) && ((await jobs()).find((job) => job.id === id)?.progress ?? 0) > 0.31);
    return Number((await readFile(lock(), "utf8")).trim());
  };
  const nothingLeft = async (id: string): Promise<void> => {
    await waitFor("every process of the job to be gone", async () => (await processesOfJob(id)).length === 0, 15_000).catch(async (error: Error) => {
      for (const pid of await processesOfJob(id)) console.log(pid, (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0").join(" ").slice(0, 200), (await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")).split(" ").slice(0, 5).join(" "));
      throw error;
    });
    const left = await readdir(path.join(server.dir, "post", SID, "studio")).catch(() => []);
    if (left.length > 0) console.log(execFileSync("find", [path.join(server.dir, "post", SID, "studio")], { encoding: "utf8" }));
    expect(left).toEqual([]);
    expect(await exportsCount()).toBe(0);
  };
  /** The settings the running collector reads on every job (the same object it was started with). */
  const studio = () => server.app.post.config.post.studio as NonNullable<typeof server.app.post.config.post.studio>;
  const withCommand = (command: string): void => {
    studio().command = command.split(" ");
  };

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "studio-fail-"));
    process.env.SYNCRECORD_WORKER_LOCK = lock();
    process.env.SYNCRECORD_BUNDLE_DIR = BUNDLE;
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", STUDIO_RENDER_COMMAND: COMMAND as string, STUDIO_RENDER_TIMEOUT_MIN: "30" });
    await makeSyntheticSession({ sessionId: SID, storageDir: server.dir, durationSec: 20, eventsMs: [7000], participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }], cameraSize: "1280x720", cameraFps: 30, cameraPicture: "barcode" });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
    const clips = (await api(server, "GET", url("/clips"), { token })).body as { rev: number };
    expect((await api(server, "PUT", url("/clips"), { token, json: { baseRev: clips.rev, clips: [CLIP] } })).status).toBe(200);
  }, 300_000);
  afterAll(async () => {
    delete process.env.SYNCRECORD_WORKER_LOCK;
    delete process.env.SYNCRECORD_BUNDLE_DIR;
    await server.close();
  });

  it("worker absent: a command that does not exist fails before any media work", async () => {
    withCommand(path.join(scratch, "no-such-worker"));
    const job = await finished(await order());
    expect([job.status, job.reason]).toEqual(["failed", "worker_absent"]);
    expect(job.progress ?? 0).toBeLessThan(0.1);
    await nothingLeft(job.id);
  });

  it("worker not prepared (no bundle): `check` says no, the same class", async () => {
    const wrapper = path.join(scratch, "unprepared.sh");
    await writeFile(wrapper, `#!/bin/bash\nSYNCRECORD_BUNDLE_DIR=${scratch}/empty-bundle exec ${COMMAND} "$@"\n`);
    await chmod(wrapper, 0o755);
    withCommand(wrapper);
    const job = await finished(await order());
    expect([job.status, job.reason]).toEqual(["failed", "worker_absent"]);
    await nothingLeft(job.id);
  });

  it("invalid hand-off: the worker refuses it with exit 2, no render starts", async () => {
    const wrapper = path.join(scratch, "corrupt.sh");
    await writeFile(wrapper, `#!/bin/bash\nif [ "$1" = run ]; then echo '{"version":2}' > "$2/handoff.json"; fi\nexec ${COMMAND} "$@"\n`);
    await chmod(wrapper, 0o755);
    withCommand(wrapper);
    const job = await finished(await order());
    expect([job.status, job.reason]).toEqual(["failed", "invalid_handoff"]);
    expect(job.error).toMatch(/hand-?off|invalid/i);
    await nothingLeft(job.id);
  });

  it("worker busy: another render holds its lock, exit 75", async () => {
    withCommand(COMMAND as string);
    await writeFile(lock(), String(process.pid));
    try {
      const job = await finished(await order());
      expect([job.status, job.reason]).toEqual(["failed", "worker_busy"]);
      await nothingLeft(job.id);
    } finally {
      await writeFile(lock(), "").then(async () => (await import("node:fs/promises")).rm(lock(), { force: true }));
    }
  });

  it("worker killed (SIGKILL by its pid) in the middle of a render: worker_died, and its browser goes with it", async () => {
    withCommand(COMMAND as string);
    const id = await order();
    const pid = await rendering(id);
    expect((await processesOfJob(id)).length).toBeGreaterThan(1);
    process.kill(pid, "SIGKILL");
    const job = await finished(id);
    expect([job.status, job.reason]).toEqual(["failed", "worker_died"]);
    await nothingLeft(id);
  }, 300_000);

  it("canceled during a render: the job is canceled and nothing runs on", async () => {
    withCommand(COMMAND as string);
    const id = await order();
    await rendering(id);
    expect((await api(server, "POST", url(`/jobs/${id}/cancel`), { token })).status).toBe(200);
    const job = await finished(id);
    expect(job.status).toBe("canceled");
    await nothingLeft(id);
  }, 300_000);

  it("too slow: past STUDIO_RENDER_TIMEOUT_MIN the render is stopped (timeout)", async () => {
    withCommand(COMMAND as string);
    studio().timeoutMs = 25_000;
    const job = await finished(await order());
    expect([job.status, job.reason]).toEqual(["failed", "timeout"]);
    await nothingLeft(job.id);
  }, 300_000);

  it("a render after all of that still works (no state is left behind)", async () => {
    withCommand(COMMAND as string);
    studio().timeoutMs = 30 * 60_000;
    const job = await finished(await order());
    expect(job.status, `${job.reason}: ${job.error}`).toBe("done");
    expect(await exportsCount()).toBe(1);
  }, 600_000);
});

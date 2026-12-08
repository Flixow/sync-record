import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FasterWhisperEngine } from "../../src/server/post/asr.js";
import { runTool, ToolError, type ToolContext } from "../../src/server/post/exec.js";
import { cpuCapacity, memoryCapacityBytes, modelsFittingIn, planAsr } from "../../src/server/post/memory.js";
import { testConfig } from "./helpers.js";

const GIB = 1024 ** 3;
const files = (map: Record<string, string>) => (file: string) => map[file] ?? null;
const meminfo = (kb: number) => `MemTotal:       ${kb} kB\nMemFree: 1 kB\n`;

describe("memory capacity and model choice", () => {
  it("takes the lower of the cgroup limit and the machine memory", () => {
    // the container allows 4 GiB but the Docker VM behind it has 970 MiB
    expect(memoryCapacityBytes(files({ "/sys/fs/cgroup/memory.max": "4294967296\n", "/proc/meminfo": meminfo(993904) }))).toBe(993904 * 1024);
    expect(memoryCapacityBytes(files({ "/sys/fs/cgroup/memory.max": "1073741824\n", "/proc/meminfo": meminfo(16 * 1024 * 1024) }))).toBe(GIB);
    expect(memoryCapacityBytes(files({ "/sys/fs/cgroup/memory.max": "max\n", "/proc/meminfo": meminfo(8 * 1024 * 1024) }))).toBe(8 * GIB);
    expect(memoryCapacityBytes(files({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n", "/proc/meminfo": meminfo(2 * 1024 * 1024) }))).toBe(2 * GIB);
    expect(memoryCapacityBytes(files({}))).toBeNull();
  });

  it("picks the largest model that fits and none when even base does not", () => {
    expect(modelsFittingIn(8 * GIB)[0]).toBe("deepdml/faster-whisper-large-v3-turbo-ct2");
    expect(modelsFittingIn(2 * GIB)).toEqual(["small", "base"]);
    expect(modelsFittingIn(993904 * 1024)).toEqual(["base"]);
    expect(modelsFittingIn(300 * 1024 ** 2)).toEqual([]);
    expect(modelsFittingIn(null)).toHaveLength(3);
  });
});

describe("CPUs and the plan of a transcript job", () => {
  it("takes the container quota when it is lower than the machine", () => {
    expect(cpuCapacity(12, files({ "/sys/fs/cgroup/cpu.max": "200000 100000\n" }))).toBe(2);
    expect(cpuCapacity(12, files({ "/sys/fs/cgroup/cpu.max": "max 100000\n" }))).toBe(12);
    expect(cpuCapacity(4, files({ "/sys/fs/cgroup/cpu.max": "800000 100000\n" }))).toBe(4);
    expect(cpuCapacity(12, files({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "300000\n", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n" }))).toBe(3);
    expect(cpuCapacity(12, files({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1\n", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n" }))).toBe(12);
    expect(cpuCapacity(8, files({}))).toBe(8);
    expect(cpuCapacity(8, files({ "/sys/fs/cgroup/cpu.max": "50000 100000\n" }))).toBe(1);
  });

  const turbo = "deepdml/faster-whisper-large-v3-turbo-ct2";
  const plan = (extra: Partial<Parameters<typeof planAsr>[0]>) => planAsr({ cpus: 12, threads: 0, workers: 0, capacityBytes: 22 * GIB, model: turbo, ...extra });

  it("uses every CPU: one decoder per four CPUs, so the speakers are decoded side by side", () => {
    expect(plan({})).toEqual({ threads: 4, workers: 3 });
    // the production server: 6 vCPU, two speakers at once instead of one decoder of 4 threads on 75% of the CPUs
    expect(plan({ cpus: 6 })).toEqual({ threads: 3, workers: 2 });
    expect(plan({ cpus: 8 })).toEqual({ threads: 4, workers: 2 });
  });

  it("stays on fewer decoders when the CPUs or the memory for another one are missing", () => {
    expect(plan({ cpus: 4 })).toEqual({ threads: 4, workers: 1 });
    expect(plan({ cpus: 1 })).toEqual({ threads: 1, workers: 1 });
    expect(plan({ capacityBytes: 3 * GIB })).toEqual({ threads: 4, workers: 1 });
    expect(plan({ capacityBytes: null })).toEqual({ threads: 4, workers: 1 });
    expect(plan({ capacityBytes: 3.5 * GIB })).toEqual({ threads: 4, workers: 2 });
    expect(plan({ capacityBytes: 4 * GIB })).toEqual({ threads: 4, workers: 3 });
  });

  it("uses what the operator set, as given", () => {
    expect(plan({ threads: 6, workers: 1 })).toEqual({ threads: 6, workers: 1 });
    expect(plan({ workers: 3, capacityBytes: 3 * GIB })).toEqual({ threads: 4, workers: 3 });
    expect(plan({ cpus: 6, workers: 1 })).toEqual({ threads: 4, workers: 1 });
  });
});

const ctx = (): ToolContext => ({ jobId: "j1", signal: new AbortController().signal, nice: 0, onPid: () => undefined });

/**
 * A stand-in for the Python worker (a node script: the engine runs it as `python -c <worker> <setup json>`). It speaks the worker's
 * line protocol. `killOnLoad` models are killed while loading, `killOnRequest` models when the first real request arrives.
 * Replies come back in reverse order of arrival after a delay, so a client that matched replies by position would get them wrong.
 */
async function fakePython(killOnLoad: string[], killOnRequest: string[] = []): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-fakepy-"));
  const file = path.join(dir, "python");
  await writeFile(
    file,
    `#!/usr/bin/env node
const setup = JSON.parse(process.argv[4]);
if (process.env.FAKE_PID_FILE) require("node:fs").writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
if (process.env.FAKE_LAUNCH_LOG) require("node:fs").appendFileSync(process.env.FAKE_LAUNCH_LOG, "x");
if (${JSON.stringify(killOnLoad)}.includes(setup.model)) process.kill(process.pid, "SIGKILL");
const lines = require("node:readline").createInterface({ input: process.stdin });
const pending = [];
let timer = null;
const flush = () => { timer = null; while (pending.length) process.stdout.write(JSON.stringify(pending.pop()) + "\\n"); };
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
lines.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.files.length > 0 && ${JSON.stringify(killOnRequest)}.includes(setup.model)) process.kill(process.pid, "SIGKILL");
  const files = req.files.map((name) => req.op === "detect"
    ? { lang: name.includes("pl") ? "pl" : "en", prob: 0.9, sec: name.includes("long") ? 10 : 1 }
    : { lang: req.lang || "pl", words: [{ w: setup.model + ":" + name, s: 0, e: 1 }] });
  pending.push({ id: req.id, files });
  if (!timer) timer = setTimeout(flush, 30);
});
`,
  );
  await chmod(file, 0o755);
  return file;
}

describe("speech engine under memory pressure", () => {
  const engineFor = async (killOnLoad: string[], capacity: number | null, env: Record<string, string> = {}, killOnRequest: string[] = []) => {
    const python = await fakePython(killOnLoad, killOnRequest);
    const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-asr-"));
    return new FasterWhisperEngine(testConfig(dir, { ASR_PYTHON: python, ...env }), capacity);
  };
  const options = { threads: 1, workers: 2 };

  it("falls back to a smaller model when the system kills the larger one while it loads", async () => {
    const engine = await engineFor(["deepdml/faster-whisper-large-v3-turbo-ct2", "small"], 8 * GIB);
    expect(engine.model).toBe("deepdml/faster-whisper-large-v3-turbo-ct2");
    const session = await engine.open(ctx(), options);
    const words = await session.transcribe(["a.wav"], "pl");
    expect(engine.model).toBe("base");
    expect(words[0]?.[0]?.w).toBe("base:a.wav");
    await session.close();
  });

  it("repeats a request on the smaller model when the system kills the worker in the middle of a job, for every request that was waiting", async () => {
    const engine = await engineFor([], 8 * GIB, {}, ["deepdml/faster-whisper-large-v3-turbo-ct2"]);
    const session = await engine.open(ctx(), options);
    const [first, second] = await Promise.all([session.transcribe(["a.wav"], "pl"), session.transcribe(["b.wav"], "pl")]);
    expect(engine.model).toBe("small");
    expect(first[0]?.[0]?.w).toBe("small:a.wav");
    expect(second[0]?.[0]?.w).toBe("small:b.wav");
    await session.close();
  });

  it("reports not enough memory when the smallest model is killed too, and when nothing fits", async () => {
    const killed = await engineFor(["base"], 1 * GIB);
    await expect(killed.open(ctx(), options)).rejects.toThrow(/Not enough memory.*base was killed by the system.*SIGKILL/s);
    const none = await engineFor([], 200 * 1024 ** 2);
    await expect(none.open(ctx(), options)).rejects.toThrow(/Not enough memory.*200 MiB/);
  });

  it("does not replace a model the user pinned", async () => {
    const engine = await engineFor(["small"], 8 * GIB, { ASR_MODEL: "small" });
    await expect(engine.open(ctx(), options)).rejects.toThrow(/Not enough memory.*small was killed/s);
    expect(engine.model).toBe("small");
  });

  it("fails every waiting request when no smaller model is left, without loading the same model again", async () => {
    const launchLog = path.join(await mkdtemp(path.join(tmpdir(), "syncrecord-launch-")), "log");
    process.env.FAKE_LAUNCH_LOG = launchLog;
    try {
      const engine = await engineFor([], 8 * GIB, { ASR_MODEL: "small" }, ["small"]);
      const session = await engine.open(ctx(), options);
      const results = await Promise.allSettled([session.transcribe(["a.wav"], "pl"), session.transcribe(["b.wav"], "pl")]);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        expect(String((result as PromiseRejectedResult).reason)).toMatch(/Not enough memory.*small was killed/s);
      }
      expect((await readFile(launchLog, "utf8")).length).toBe(1);
      await session.close();
    } finally {
      delete process.env.FAKE_LAUNCH_LOG;
    }
  });

  it("serves overlapping requests from one worker and matches every reply to its request", async () => {
    const engine = await engineFor([], 8 * GIB);
    const session = await engine.open(ctx(), options);
    const names = ["a.wav", "b.wav", "c.wav", "d.wav"];
    const answers = await Promise.all(names.map((name) => session.transcribe([name], "pl")));
    expect(answers.map((words) => words[0]?.[0]?.w?.split(":")[1])).toEqual(names);
    await session.close();
  });

  it("detects the language by the weight of the speech, not by the number of files", async () => {
    const engine = await engineFor([], 8 * GIB);
    const session = await engine.open(ctx(), options);
    // two short English files weigh 1.8; one long Polish one weighs 9
    expect(await session.detectLanguage(["en-1.wav", "en-2.wav", "pl-long.wav"])).toBe("pl");
    await session.close();
  });

  it("ends the request that waits and the worker when the job is canceled", async () => {
    const controller = new AbortController();
    const engine = await engineFor([], 8 * GIB);
    const session = await engine.open({ ...ctx(), signal: controller.signal }, options);
    const waiting = session.transcribe(["a.wav"], "pl");
    controller.abort();
    await expect(waiting).rejects.toThrow(/canceled/);
    await expect(session.transcribe(["b.wav"], "pl")).rejects.toThrow(/canceled/);
    await session.close();
  });

  it("stops the worker process when the session is closed", async () => {
    const pidFile = path.join(await mkdtemp(path.join(tmpdir(), "syncrecord-pid-")), "pid");
    process.env.FAKE_PID_FILE = pidFile;
    try {
      const engine = await engineFor([], 8 * GIB);
      const session = await engine.open(ctx(), options);
      await session.transcribe(["a.wav"], "pl");
      const pid = Number(await readFile(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();
      await session.close();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      delete process.env.FAKE_PID_FILE;
    }
  });
});

describe("tool errors", () => {
  it("names the signal and keeps the stderr tail instead of 'exited with null'", async () => {
    const error = await runTool(ctx(), "sh", ["-c", "echo boom >&2; kill -9 $$"]).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).message).toBe("sh was stopped by SIGKILL (usually the system ran out of memory): boom");
    expect((error as ToolError).signal).toBe("SIGKILL");
  });
});

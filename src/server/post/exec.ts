import { spawn } from "node:child_process";
import { setPriority } from "node:os";

/** What a running job lends to the tools it starts: cancellation, niceness and a record of the child's process group. */
export interface ToolContext {
  jobId: string;
  signal: AbortSignal;
  nice: number;
  /** Called with the child's process group id when it starts and with null when it ended. */
  onPid(pid: number | null): void;
}

export interface ToolOptions {
  /** Receives raw stdout (used for tools that stream data, such as PCM for the waveform). */
  onStdout?: (chunk: Buffer) => void;
  /** Receives one line of the `-progress` stream of ffmpeg (key=value). */
  onProgressLine?: (line: string) => void;
  /** Extra environment variables. */
  env?: Record<string, string>;
  cwd?: string;
}

export interface ToolResult {
  stdout: string;
  stderr: string;
}

export class ToolError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string,
    readonly signal: NodeJS.Signals | null = null,
  ) {
    super(message);
  }
}

export class CanceledError extends Error {
  constructor() {
    super("canceled");
  }
}

const TAIL = 4000;

export function describeExit(cmd: string, code: number | null, signal: NodeJS.Signals | null, stderr: string): string {
  const tail = stderr.trim().split("\n").slice(-3).join(" | ");
  const how = signal
    ? `was stopped by ${signal}${signal === "SIGKILL" ? " (usually the system ran out of memory)" : ""}`
    : `exited with ${code}`;
  return tail ? `${cmd} ${how}: ${tail}` : `${cmd} ${how}`;
}

/**
 * Runs an external tool in its own process group at the job's niceness. The group id is reported through
 * `onPid`, so the runner can remove a leftover child after a crash, and cancellation ends the whole group.
 * File descriptor 3 carries ffmpeg's `-progress` output so stdout stays free for data.
 */
export function runTool(ctx: ToolContext, cmd: string, args: string[], options: ToolOptions = {}): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    if (ctx.signal.aborted) {
      reject(new CanceledError());
      return;
    }
    const child = spawn(cmd, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      env: { ...process.env, ...options.env, SYNCRECORD_JOB: ctx.jobId },
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    const pid = child.pid;
    if (pid === undefined) {
      child.once("error", (error) => reject(new ToolError(`cannot start ${cmd}: ${error.message}`, null, "")));
      return;
    }
    try {
      setPriority(pid, ctx.nice);
    } catch {
      // Niceness is a courtesy: a platform that refuses it still runs the job.
    }
    ctx.onPid(pid);

    let stdout = "";
    let stderr = "";
    let canceled = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (options.onStdout) options.onStdout(chunk);
      else if (stdout.length < TAIL * 4) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-TAIL);
    });
    const progress = child.stdio[3];
    if (progress && "on" in progress) {
      let pending = "";
      progress.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        let newline = pending.indexOf("\n");
        while (newline !== -1) {
          options.onProgressLine?.(pending.slice(0, newline).trim());
          pending = pending.slice(newline + 1);
          newline = pending.indexOf("\n");
        }
      });
    }

    const kill = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-pid, signal);
      } catch {
        // already gone
      }
    };
    let hardKill: NodeJS.Timeout | null = null;
    const onAbort = (): void => {
      canceled = true;
      kill("SIGTERM");
      hardKill = setTimeout(() => kill("SIGKILL"), 3000);
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => {
      ctx.signal.removeEventListener("abort", onAbort);
      if (hardKill) clearTimeout(hardKill);
      ctx.onPid(null);
      reject(new ToolError(`cannot run ${cmd}: ${error.message}`, null, stderr));
    });
    // The group leader is gone: whatever of its group is left (a renderer's browser after its worker was killed) holds the pipes open and would keep this job waiting.
    child.once("exit", () => kill("SIGKILL"));
    child.once("close", (code, signal) => {
      ctx.signal.removeEventListener("abort", onAbort);
      if (hardKill) clearTimeout(hardKill);
      ctx.onPid(null);
      if (canceled) reject(new CanceledError());
      else if (code === 0) resolve({ stdout, stderr });
      else reject(new ToolError(describeExit(cmd, code, signal, stderr), code, stderr, signal));
    });
  });
}

/**
 * A long-lived child that talks in lines: the owner writes lines to its stdin and gets the lines of its stdout one by one.
 * Same process group, niceness and cancellation rules as `runTool`. `exited` settles once the child is gone: with null for a
 * clean exit (code 0), a `CanceledError` after cancellation, otherwise the `ToolError` that says how it ended.
 */
export class LineProcess {
  readonly exited: Promise<ToolError | CanceledError | null>;
  private readonly child: ReturnType<typeof spawn>;
  private ended = false;

  private constructor(
    child: ReturnType<typeof spawn>,
    exited: Promise<ToolError | CanceledError | null>,
  ) {
    this.child = child;
    this.exited = exited;
    void exited.then(() => {
      this.ended = true;
    });
  }

  static start(ctx: ToolContext, cmd: string, args: string[], onLine: (line: string) => void, options: Pick<ToolOptions, "env" | "cwd"> = {}): LineProcess {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...options.env, SYNCRECORD_JOB: ctx.jobId },
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    const exited = new Promise<ToolError | CanceledError | null>((resolve) => {
      const pid = child.pid;
      if (pid === undefined) {
        child.once("error", (error) => resolve(new ToolError(`cannot start ${cmd}: ${error.message}`, null, "")));
        return;
      }
      try {
        setPriority(pid, ctx.nice);
      } catch {
        // Niceness is a courtesy: a platform that refuses it still runs the job.
      }
      ctx.onPid(pid);
      let stderr = "";
      let pending = "";
      let canceled = false;
      child.stdout?.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        let newline = pending.indexOf("\n");
        while (newline !== -1) {
          const line = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          if (line) onLine(line);
          newline = pending.indexOf("\n");
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-TAIL);
      });
      // a write to a child that is gone must not take the server down
      child.stdin?.on("error", () => undefined);
      const kill = (signal: NodeJS.Signals): void => {
        try {
          process.kill(-pid, signal);
        } catch {
          // already gone
        }
      };
      let hardKill: NodeJS.Timeout | null = null;
      const onAbort = (): void => {
        canceled = true;
        kill("SIGTERM");
        hardKill = setTimeout(() => kill("SIGKILL"), 3000);
      };
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
      const settle = (result: ToolError | CanceledError | null): void => {
        ctx.signal.removeEventListener("abort", onAbort);
        if (hardKill) clearTimeout(hardKill);
        ctx.onPid(null);
        resolve(result);
      };
      child.once("error", (error) => settle(new ToolError(`cannot run ${cmd}: ${error.message}`, null, stderr)));
      child.once("close", (code, signal) => {
        if (canceled) settle(new CanceledError());
        else if (code === 0) settle(null);
        else settle(new ToolError(describeExit(cmd, code, signal, stderr), code, stderr, signal));
      });
    });
    return new LineProcess(child, exited);
  }

  /** Writes one line (a newline is added). Silently dropped when the child is gone: `exited` reports that. */
  send(line: string): void {
    if (!this.ended) this.child.stdin?.write(`${line}\n`);
  }

  /** Ends the child politely: closes its input and, if it is still there after the grace period, stops its group. */
  stop(graceMs = 3000): void {
    if (this.ended) return;
    this.child.stdin?.end();
    const pid = this.child.pid;
    if (pid === undefined) return;
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }, graceMs);
    timer.unref();
    void this.exited.then(() => clearTimeout(timer));
  }
}

export interface FfmpegRun {
  ffmpegPath: string;
  threads: number;
  /** Duration the run should produce, in seconds; turns ffmpeg progress into a fraction. */
  expectedSec?: number;
  onProgress?: (fraction: number) => void;
}

/** Runs ffmpeg with the options every job shares. `args` are everything after the global options. */
export function ffmpeg(ctx: ToolContext, run: FfmpegRun, args: string[], options: Pick<ToolOptions, "onStdout"> = {}): Promise<ToolResult> {
  const global = ["-nostdin", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:3", "-y"];
  return runTool(ctx, run.ffmpegPath, [...global, ...args], {
    ...options,
    onProgressLine: (line) => {
      if (!run.onProgress || !run.expectedSec) return;
      if (line.startsWith("out_time_us=")) {
        const micro = Number(line.slice("out_time_us=".length));
        if (Number.isFinite(micro) && micro >= 0) run.onProgress(Math.min(1, micro / 1e6 / run.expectedSec));
      }
    },
  });
}

/** Resolved thread count for a tool: the setting, or min(4, cpus). */
export function threadsFor(configured: number, cpus: number): number {
  return configured > 0 ? configured : Math.max(1, Math.min(4, cpus));
}

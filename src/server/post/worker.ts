// CPU-heavy work of post-production (the scene plan, the per-sample analysis of the conformed audio) runs in worker threads, never on the
// event loop that serves every request and every upload of a live call: one long loop there stalls the whole collector (S-1160, 53 s).

import { Worker } from "node:worker_threads";

/**
 * Starts the worker module `name` (a file next to this one). The built server runs the compiled `.js`; under tsx or vitest this module is
 * the `.ts` source, and the worker loads its `.ts` sibling through tsx (a devDependency, present wherever the sources run).
 */
export function startWorker(name: string, workerData?: unknown): Worker {
  const source = import.meta.url.endsWith(".ts");
  return new Worker(new URL(`./${name}${source ? ".ts" : ".js"}`, import.meta.url), { workerData, ...(source ? { execArgv: ["--import", "tsx"] } : {}) });
}

/** What a worker posts when its work failed: the message and the errno code, which a structured clone of an Error would drop. */
export interface WorkerFailure {
  error: string;
  code?: string;
}

/** An Error with the errno code of a worker failure, so callers can tell a missing file (`ENOENT`) from a fault. */
export function workerError(failure: WorkerFailure): Error {
  return Object.assign(new Error(failure.error), failure.code === undefined ? {} : { code: failure.code });
}

/** The posted failure of an error thrown inside a worker. */
export function failureOf(error: unknown): WorkerFailure {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return { error: error instanceof Error ? error.message : String(error), ...(typeof code === "string" ? { code } : {}) };
}

/** Runs a worker that posts exactly one message (its result, or a `WorkerFailure` with `failed: true`) and ends. */
export function runWorker<T>(name: string, workerData: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const worker = startWorker(name, workerData);
    let settled = false;
    worker.once("message", (message: { failed?: true } & Partial<WorkerFailure> & { result?: T }) => {
      settled = true;
      if (message.failed) reject(workerError({ error: message.error ?? "worker failed", ...(message.code === undefined ? {} : { code: message.code }) }));
      else resolve(message.result as T);
      void worker.terminate();
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (!settled) reject(new Error(`worker ${name} exited with code ${code} before it answered`));
    });
  });
}

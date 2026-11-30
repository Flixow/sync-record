import { readFileSync } from "node:fs";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** `minBytes`: what one decoder needs; `workerBytes`: what each further decoder of the same job adds (weights are shared, activations are not). */
export const ASR_TIERS: readonly { model: string; minBytes: number; workerBytes: number }[] = [
  { model: "deepdml/faster-whisper-large-v3-turbo-ct2", minBytes: 3 * GIB, workerBytes: 512 * MIB },
  { model: "small", minBytes: 2 * GIB, workerBytes: 512 * MIB },
  { model: "base", minBytes: 600 * MIB, workerBytes: 256 * MIB },
];

type ReadText = (file: string) => string | null;

const readText: ReadText = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** Cgroup limits at or above this are "unlimited" (cgroup v1 reports a huge page-aligned number instead of "max"). */
const UNLIMITED = 2 ** 60;

export function memoryCapacityBytes(read: ReadText = readText): number | null {
  const limits: number[] = [];
  for (const file of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    const value = Number(read(file)?.trim());
    if (Number.isFinite(value) && value > 0 && value < UNLIMITED) limits.push(value);
  }
  const total = /^MemTotal:\s+(\d+)\s+kB/m.exec(read("/proc/meminfo") ?? "")?.[1];
  if (total) limits.push(Number(total) * 1024);
  return limits.length > 0 ? Math.min(...limits) : null;
}

export function modelsFittingIn(capacity: number | null): string[] {
  return ASR_TIERS.filter((tier) => capacity === null || capacity >= tier.minBytes).map((tier) => tier.model);
}

export const smallestTierBytes = (): number => ASR_TIERS[ASR_TIERS.length - 1]?.minBytes ?? 0;

/** CPUs this process may use: the machine's, or the container's quota when that is lower (cgroup v2 `cpu.max`, then v1). */
export function cpuCapacity(hostCpus: number, read: ReadText = readText): number {
  let quota: number | null = null;
  const v2 = read("/sys/fs/cgroup/cpu.max")?.trim().split(/\s+/);
  if (v2 && v2[0] !== "max" && Number(v2[0]) > 0 && Number(v2[1]) > 0) quota = Number(v2[0]) / Number(v2[1]);
  else if (!v2) {
    const cfs = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")?.trim());
    const period = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_period_us")?.trim());
    if (Number.isFinite(cfs) && cfs > 0 && Number.isFinite(period) && period > 0) quota = cfs / period;
  }
  return Math.max(1, quota === null ? hostCpus : Math.min(hostCpus, Math.floor(quota)));
}

export interface AsrPlanInput {
  cpus: number;
  /** `POST_THREADS`: threads per decoder; 0 chooses. */
  threads: number;
  /** `ASR_WORKERS`: decoders side by side; 0 chooses. */
  workers: number;
  capacityBytes: number | null;
  model: string;
}

/** The most decoders a job runs side by side on its own; more only pay off on bigger machines than the ones measured. */
const MAX_AUTO_WORKERS = 2;
/** More threads per decoder did not decode faster in the benchmark (scripts/asr-bench, docs/asr-bench.md). */
const MAX_AUTO_THREADS = 4;
/** Share of the CPUs speech recognition may take: the rest is for ffmpeg, the web server and a call in progress. */
const CPU_SHARE = 0.75;

/**
 * Threads per decoder and the number of decoders for one transcript job. Two decoders only when the CPUs and the memory
 * (one model plus the extra of the second decoder) are there; a value set by the operator is used as given.
 */
export function planAsr(input: AsrPlanInput): { threads: number; workers: number } {
  const budget = Math.max(1, Math.floor(input.cpus * CPU_SHARE));
  const tier = ASR_TIERS.find((candidate) => candidate.model === input.model) ?? ASR_TIERS[0];
  let workers = input.workers;
  if (workers === 0) {
    const roomy = input.capacityBytes !== null && tier !== undefined && input.capacityBytes >= tier.minBytes + tier.workerBytes;
    workers = roomy && budget >= 2 * MAX_AUTO_THREADS ? MAX_AUTO_WORKERS : 1;
  }
  const threads = input.threads > 0 ? input.threads : Math.max(1, Math.min(MAX_AUTO_THREADS, Math.floor(budget / workers)));
  return { threads, workers };
}

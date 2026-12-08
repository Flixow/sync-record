// Measurement helpers of tests/e2e/participant-load.spec.ts: what a recording call costs one participant's machine. Four groups:
// browser CPU per process type (`CpuSampler`), the recorder's upload requests (`UploadLog`), the continuity of the pictures on the stage
// (`installLoadProbes`; read with `endFrameWindow`, `readCaptures` and `readRtc`) and the integrity of the recorded files (`probeFile`).
//
// The helpers use only the browser, the collector's public API and ffprobe, never constants of src/web, so the same file measures the
// code before and after a change.

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { loadavg } from "node:os";
import type { Browser, BrowserContext, BrowserContextOptions, CDPSession, Page, Request } from "@playwright/test";
import { intervals, round } from "./media-stats.js";

// ---- CPU ----

/** Cumulative CPU time of every browser process at one instant, and of the whole machine (the host is shared, so its load qualifies every number). */
export interface CpuSample {
  label: string;
  atMs: number;
  processes: { id: number; type: string; cpuSec: number }[];
  /** CPU seconds the whole machine spent busy so far (everything but idle and iowait, /proc/stat). */
  hostBusySec: number;
  load1: number;
}

/** Whole-machine CPU seconds that were not idle, from /proc/stat (USER_HZ is 100 on Linux). */
function hostBusySec(): number {
  const fields = readFileSync("/proc/stat", "utf8").split("\n", 1)[0]!.trim().split(/\s+/).slice(1).map(Number);
  const total = fields.reduce((sum, value) => sum + value, 0);
  const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
  return (total - idle) / 100;
}

/** `SystemInfo.getProcessInfo` of the browser's own DevTools session: one entry per browser, renderer, gpu and utility process. */
export class CpuSampler {
  readonly samples: CpuSample[] = [];

  private constructor(private readonly cdp: CDPSession) {}

  static async open(browser: Browser): Promise<CpuSampler> {
    return new CpuSampler(await browser.newBrowserCDPSession());
  }

  async sample(label: string): Promise<CpuSample> {
    const { processInfo } = (await this.cdp.send("SystemInfo.getProcessInfo" as never)) as unknown as { processInfo: { id: number; type: string; cpuTime: number }[] };
    const sample: CpuSample = {
      label,
      atMs: Date.now(),
      processes: processInfo.map((info) => ({ id: info.id, type: info.type, cpuSec: info.cpuTime })),
      hostBusySec: hostBusySec(),
      load1: loadavg()[0] ?? 0,
    };
    this.samples.push(sample);
    return sample;
  }

  async close(): Promise<void> {
    await this.cdp.detach().catch(() => undefined);
  }
}

export interface CpuInterval {
  fromLabel: string;
  toLabel: string;
  wallSec: number;
  /** CPU seconds per process type spent in the interval. */
  cpuSecByType: Record<string, number>;
  /** Average cores the browser used in the interval, per type and in all. */
  coresByType: Record<string, number>;
  cores: number;
  /** Average cores the whole machine had busy (this browser, the collector, the media server and everybody else on the shared host). */
  hostCores: number;
  load1: number;
}

/**
 * CPU of the browser between two samples, per process type. A process that is new since the previous sample counts all its CPU time
 * (a renderer that restarted must not make the total go backwards); one that is gone has already reported what it had.
 */
export function cpuInterval(previous: CpuSample, current: CpuSample): CpuInterval {
  const before = new Map(previous.processes.map((process) => [process.id, process.cpuSec]));
  const cpuSecByType: Record<string, number> = {};
  for (const process of current.processes) {
    const delta = Math.max(0, process.cpuSec - (before.get(process.id) ?? 0));
    cpuSecByType[process.type] = (cpuSecByType[process.type] ?? 0) + delta;
  }
  const wallSec = (current.atMs - previous.atMs) / 1000;
  const total = Object.values(cpuSecByType).reduce((sum, value) => sum + value, 0);
  return {
    fromLabel: previous.label,
    toLabel: current.label,
    wallSec: round(wallSec, 2),
    cpuSecByType: mapValues(cpuSecByType, (value) => round(value, 2)),
    coresByType: mapValues(cpuSecByType, (value) => round(value / wallSec, 3)),
    cores: round(total / wallSec, 3),
    hostCores: round((current.hostBusySec - previous.hostBusySec) / wallSec, 2),
    load1: round(current.load1, 1),
  };
}

/** The intervals between consecutive samples from `from` to `to` (inclusive indices of `samples`), and their sum as one interval. */
export function cpuWindow(samples: readonly CpuSample[], from: number, to: number): { total: CpuInterval; series: CpuInterval[] } {
  const series: CpuInterval[] = [];
  for (let index = from + 1; index <= to; index++) series.push(cpuInterval(samples[index - 1]!, samples[index]!));
  const wallSec = series.reduce((sum, part) => sum + part.wallSec, 0);
  const cpuSecByType: Record<string, number> = {};
  for (const part of series) for (const [type, value] of Object.entries(part.cpuSecByType)) cpuSecByType[type] = (cpuSecByType[type] ?? 0) + value;
  const total = Object.values(cpuSecByType).reduce((sum, value) => sum + value, 0);
  const hostBusy = series.reduce((sum, part) => sum + part.hostCores * part.wallSec, 0);
  return {
    series,
    total: {
      fromLabel: samples[from]!.label,
      toLabel: samples[to]!.label,
      wallSec: round(wallSec, 2),
      cpuSecByType: mapValues(cpuSecByType, (value) => round(value, 2)),
      coresByType: mapValues(cpuSecByType, (value) => round(value / wallSec, 3)),
      cores: round(total / wallSec, 3),
      hostCores: round(hostBusy / wallSec, 2),
      load1: round(series.reduce((sum, part) => sum + part.load1, 0) / Math.max(1, series.length), 1),
    },
  };
}

function mapValues<T, U>(record: Record<string, T>, map: (value: T) => U): Record<string, U> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value)]));
}

/** Main-thread CPU and busy time of one page's renderer (`Performance.getMetrics`), cumulative; tells the host's page from the guest's, which `SystemInfo` does not. */
export class PageCpu {
  private constructor(private readonly cdp: CDPSession) {}

  static async open(page: Page): Promise<PageCpu> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    return new PageCpu(cdp);
  }

  async read(): Promise<Record<string, number>> {
    const { metrics } = await this.cdp.send("Performance.getMetrics");
    const wanted = ["TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "ThreadTime"];
    return Object.fromEntries(metrics.filter((metric) => wanted.includes(metric.name)).map((metric) => [metric.name, metric.value]));
  }

  async close(): Promise<void> {
    await this.cdp.detach().catch(() => undefined);
  }
}

/** Difference of two `PageCpu.read()` results, in seconds. */
export function pageCpuDelta(from: Record<string, number>, to: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.keys(to).map((name) => [name, round((to[name] ?? 0) - (from[name] ?? 0), 2)]));
}

/** What `cpu.stat` of a control group that has a CPU quota says about the quota holding its processes back; the counters only grow, so subtract two readings. */
export interface CpuThrottle {
  /** Enforcement periods the group has lived through (`nr_periods`, 100 ms each by default). */
  periods: number;
  /** Periods in which the group used its whole quota and was stopped until the next one (`nr_throttled`). */
  throttledPeriods: number;
  /** Time the group's processes spent stopped by the quota, summed over all of them (`throttled_usec`). */
  throttledSec: number;
}

/** One Linux control group that holds browser processes. Chrome's helper processes need not share the browser process's group: a service's quota may bind the renderers and not the browser. */
export interface BrowserCgroup {
  path: string;
  /** How many processes of each type (as `SystemInfo.getProcessInfo` names them) run in this group. */
  processTypes: Record<string, number>;
  /** `cpu.max` of every control group from this one up to the root that sets a limit ("200000 100000" is two cores); empty when nothing limits the processes. */
  cpuLimits: string[];
  /** `cpu.stat` of the lowest group that sets a limit; null when nothing does. */
  throttle: CpuThrottle | null;
  /** `memory.max` of the group, MiB; null when unlimited. */
  memoryMaxMiB: number | null;
  /** Memory the group has used so far, MiB (`memory.current`, and `memory.peak` where the kernel has it); includes the page cache of the recordings the browser wrote. */
  memoryCurrentMiB: number | null;
  memoryPeakMiB: number | null;
  /** Memory of the group that was swapped out, MiB: now and at its highest. */
  swapCurrentMiB: number | null;
  swapPeakMiB: number | null;
}

/** The control groups of the browser's processes (`SystemInfo.getProcessInfo` ids are process ids), with their CPU limits and memory; empty where cgroups are not readable. */
export function browserCgroups(processes: readonly { id: number; type: string }[]): BrowserCgroup[] {
  const read = (file: string): string | null => {
    try {
      return readFileSync(file, "utf8").trim();
    } catch {
      return null;
    }
  };
  const mebibytes = (value: string | null): number | null => (value === null || value === "max" ? null : round(Number(value) / 1024 / 1024, 0));
  const groups: Record<string, BrowserCgroup> = {};
  for (const process of processes) {
    const path = /^0::(.*)$/m.exec(read(`/proc/${process.id}/cgroup`) ?? "")?.[1];
    if (path === undefined) continue;
    const known = groups[path];
    if (known) {
      known.processTypes[process.type] = (known.processTypes[process.type] ?? 0) + 1;
      continue;
    }
    const cpuLimits: string[] = [];
    let throttle: CpuThrottle | null = null;
    for (let current = path; current !== ""; current = current.slice(0, current.lastIndexOf("/"))) {
      const limit = read(`/sys/fs/cgroup${current}/cpu.max`);
      if (limit === null || limit.startsWith("max ")) continue;
      cpuLimits.push(`${current}: ${limit}`);
      const stat = read(`/sys/fs/cgroup${current}/cpu.stat`) ?? "";
      const counter = (name: string): number => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
      throttle ??= { periods: counter("nr_periods"), throttledPeriods: counter("nr_throttled"), throttledSec: round(counter("throttled_usec") / 1e6, 1) };
    }
    groups[path] = {
      path,
      processTypes: { [process.type]: 1 },
      cpuLimits,
      throttle,
      memoryMaxMiB: mebibytes(read(`/sys/fs/cgroup${path}/memory.max`)),
      memoryCurrentMiB: mebibytes(read(`/sys/fs/cgroup${path}/memory.current`)),
      memoryPeakMiB: mebibytes(read(`/sys/fs/cgroup${path}/memory.peak`)),
      swapCurrentMiB: mebibytes(read(`/sys/fs/cgroup${path}/memory.swap.current`)),
      swapPeakMiB: mebibytes(read(`/sys/fs/cgroup${path}/memory.swap.peak`)),
    };
  }
  return Object.values(groups);
}

/** How far a CPU quota held the browser back during an interval. */
export interface CgroupThrottle {
  path: string;
  processTypes: Record<string, number>;
  cpuLimits: string[];
  periods: number;
  throttledPeriods: number;
  /** `throttledPeriods` of `periods`: 0.8 means the processes hit their quota in four periods of five, so they were CPU-starved and the run measures the quota, not the code. */
  throttledShare: number;
  throttledSec: number;
}

/** The cgroups at the end of a measurement and how much their quotas throttled since the first readings. */
export interface CgroupSection {
  atTakeStop: BrowserCgroup[];
  throttledDuringTake: CgroupThrottle[];
}

/** The quota throttling between two readings of `browserCgroups`, for every group that has a quota; a group that was not there before counts from zero. */
export function cgroupSection(from: readonly BrowserCgroup[], to: readonly BrowserCgroup[]): CgroupSection {
  const before: Record<string, CpuThrottle | null> = Object.fromEntries(from.map((group) => [group.path, group.throttle]));
  const throttledDuringTake: CgroupThrottle[] = [];
  for (const group of to) {
    if (group.throttle === null) continue;
    const earlier = before[group.path];
    const periods = group.throttle.periods - (earlier?.periods ?? 0);
    const throttledPeriods = group.throttle.throttledPeriods - (earlier?.throttledPeriods ?? 0);
    throttledDuringTake.push({
      path: group.path,
      processTypes: group.processTypes,
      cpuLimits: group.cpuLimits,
      periods,
      throttledPeriods,
      throttledShare: periods > 0 ? round(throttledPeriods / periods, 3) : 0,
      throttledSec: round(group.throttle.throttledSec - (earlier?.throttledSec ?? 0), 1),
    });
  }
  return { atTakeStop: [...to], throttledDuringTake };
}

/**
 * A browser whose contexts have a screen of `screen` size (Playwright's `screen` option; the page itself keeps the harness's viewport). In headless
 * Chrome the screen that `getDisplayMedia` captures is the emulated one, so this is how a fake screen gets the size of a real laptop's. Pass it
 * as the `browser` of a seat (`SeatOptions`).
 */
export function withScreen(browser: Browser, screen: { width: number; height: number }): Browser {
  return new Proxy(browser, {
    get(target, property) {
      if (property === "newContext") return (options?: BrowserContextOptions) => target.newContext({ ...options, screen });
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The harness traces every context with screenshots, which runs a screencast of the page; that load would be part of every number measured,
 * so a measurement keeps the trace of the actions (kept when the test fails) and drops the pictures.
 */
export async function quietTracing(context: BrowserContext): Promise<void> {
  await context.tracing.stop();
  await context.tracing.start({ screenshots: false, snapshots: false });
}

// ---- uploads ----

export interface UploadEntry {
  trackId: string;
  /** The kind the page declared for this track (`camera`, `screen`, `studio`, `audio`), `unknown` when its declaration was not seen. */
  kind: string;
  offset: number;
  /** Bytes the collector confirmed for this request (its `received` less the offset); null when the request failed. */
  bytes: number | null;
  startMs: number;
  endMs: number;
  status: number | null;
}

export interface DeclaredTrack {
  trackId: string;
  kind: string;
  mime: string;
  settings: Record<string, unknown>;
}

const UPLOAD_URL = /\/api\/sessions\/[^/]+\/tracks\/([^/?]+)\/data\?offset=(\d+)/;
const DECLARE_URL = /\/api\/sessions\/[^/]+\/tracks$/;

/** Every upload PUT and track declaration of one page, with the time it took (Playwright's network events, so the page itself is not touched). */
export class UploadLog {
  readonly entries: UploadEntry[] = [];
  readonly declared = new Map<string, DeclaredTrack>();
  private readonly started = new Map<Request, number>();
  private readonly pending: Promise<void>[] = [];

  constructor(readonly name: string, page: Page) {
    page.on("request", (request) => {
      const url = request.url();
      if (request.method() === "PUT" && UPLOAD_URL.test(url)) this.started.set(request, Date.now());
      if (request.method() === "POST" && DECLARE_URL.test(url)) {
        const body = request.postDataJSON() as Partial<DeclaredTrack> | null;
        if (body?.trackId) this.declared.set(body.trackId, { trackId: body.trackId, kind: String(body.kind), mime: String(body.mime), settings: body.settings ?? {} });
      }
    });
    page.on("requestfinished", (request) => {
      if (this.started.has(request)) this.pending.push(this.finish(request, true));
    });
    page.on("requestfailed", (request) => {
      if (this.started.has(request)) this.pending.push(this.finish(request, false));
    });
  }

  private async finish(request: Request, finished: boolean): Promise<void> {
    const match = UPLOAD_URL.exec(request.url())!;
    const trackId = match[1]!;
    const offset = Number(match[2]);
    const startedAt = this.started.get(request)!;
    this.started.delete(request);
    const timing = request.timing();
    // the browser's own clock for the end of the response, when it has one; the event's arrival otherwise
    const endMs = timing.responseEnd >= 0 && timing.startTime > 0 ? timing.startTime + timing.responseEnd : Date.now();
    const response = finished ? await request.response() : null;
    const body = response?.ok() ? ((await response.json().catch(() => null)) as { received?: number } | null) : null;
    this.entries.push({
      trackId,
      kind: this.declared.get(trackId)?.kind ?? "unknown",
      offset,
      bytes: typeof body?.received === "number" ? Math.max(0, body.received - offset) : null,
      startMs: timing.startTime > 0 ? timing.startTime : startedAt,
      endMs: Math.max(endMs, startedAt),
      status: response?.status() ?? null,
    });
  }

  /** Waits for the responses that were still being read; call before summarising. */
  async settle(): Promise<void> {
    await Promise.all(this.pending);
  }
}

export interface UploadSummary {
  requests: number;
  failed: number;
  bytes: number;
  sizeBytes: { min: number; median: number; max: number };
  byKind: Record<string, { requests: number; bytes: number; medianBytes: number }>;
  /** Bytes of the requests spread evenly over the time each one took, so a request counts only for the part of it inside the window. */
  duringTake: {
    seconds: number;
    requests: number;
    bytes: number;
    meanBytesPerSec: number;
    /** Highest rate over any 10 s window of the take. */
    max10sBytesPerSec: number;
    /** Highest rate over any single second of the take (the line-rate bursts of a trickle). */
    maxBurstBytesPerSec: number;
    /** The slowest-to-send and the largest single request of the take. */
    largestRequest: { bytes: number; ms: number; bytesPerSec: number } | null;
    /** The most requests that were in flight at the same time. */
    maxConcurrent: number;
    /** Share of the take's 10 s windows in which at least one byte went out. */
    activeWindowShare: number;
  };
  afterTake: {
    /** Stop click until the last request ended; 0 when nothing was sent after. */
    drainSec: number;
    requests: number;
    bytes: number;
    meanBytesPerSec: number;
  };
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/** Bytes of `entry` that fall in [from, to], the entry's bytes spread evenly over its duration. */
function bytesWithin(entry: UploadEntry, from: number, to: number): number {
  const bytes = entry.bytes ?? 0;
  const length = entry.endMs - entry.startMs;
  if (length <= 0) return entry.startMs >= from && entry.startMs <= to ? bytes : 0;
  const overlap = Math.min(entry.endMs, to) - Math.max(entry.startMs, from);
  return overlap > 0 ? (bytes * overlap) / length : 0;
}

/** Per-bin bytes of all entries between `from` and `to`, bins of `binMs`; the last bin may be shorter. */
function bins(entries: readonly UploadEntry[], from: number, to: number, binMs: number): number[] {
  const count = Math.max(1, Math.ceil((to - from) / binMs));
  const out = new Array<number>(count).fill(0);
  for (const entry of entries) {
    const first = Math.max(0, Math.floor((entry.startMs - from) / binMs));
    const last = Math.min(count - 1, Math.floor((entry.endMs - from) / binMs));
    for (let index = first; index <= last; index++) out[index]! += bytesWithin(entry, from + index * binMs, Math.min(to, from + (index + 1) * binMs));
  }
  return out;
}

/** Summary of one page's uploads: all of them, the take (`takeStartMs` to `takeStopMs`) and what went out after the stop. */
export function summariseUploads(entries: readonly UploadEntry[], takeStartMs: number, takeStopMs: number): UploadSummary {
  const done = entries.filter((entry) => entry.bytes !== null);
  const sizes = done.map((entry) => entry.bytes!);
  const byKind: UploadSummary["byKind"] = {};
  for (const kind of new Set(done.map((entry) => entry.kind))) {
    const own = done.filter((entry) => entry.kind === kind);
    byKind[kind] = { requests: own.length, bytes: own.reduce((sum, entry) => sum + entry.bytes!, 0), medianBytes: median(own.map((entry) => entry.bytes!)) };
  }
  const seconds = (takeStopMs - takeStartMs) / 1000;
  const touching = done.filter((entry) => entry.endMs >= takeStartMs && entry.startMs <= takeStopMs);
  const duringBytes = touching.reduce((sum, entry) => sum + bytesWithin(entry, takeStartMs, takeStopMs), 0);
  const windows = bins(touching, takeStartMs, takeStopMs, 10_000);
  const seconds1 = bins(touching, takeStartMs, takeStopMs, 1000);
  const largest = touching.reduce<UploadEntry | null>((best, entry) => ((entry.bytes ?? 0) > (best?.bytes ?? -1) ? entry : best), null);
  // sweep line over the requests of the take for the most that were in flight at once
  const edges = touching.flatMap((entry) => [
    { at: entry.startMs, delta: 1 },
    { at: entry.endMs, delta: -1 },
  ]);
  edges.sort((a, b) => a.at - b.at || a.delta - b.delta);
  let inFlight = 0;
  let maxConcurrent = 0;
  for (const edge of edges) {
    inFlight += edge.delta;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
  }
  const after = done.filter((entry) => entry.endMs > takeStopMs);
  const lastEnd = after.reduce((latest, entry) => Math.max(latest, entry.endMs), takeStopMs);
  const afterBytes = after.reduce((sum, entry) => sum + bytesWithin(entry, takeStopMs, lastEnd), 0);
  const drainSec = (lastEnd - takeStopMs) / 1000;
  return {
    requests: entries.length,
    failed: entries.length - done.length,
    bytes: sizes.reduce((sum, size) => sum + size, 0),
    sizeBytes: { min: Math.min(...sizes, Infinity) === Infinity ? 0 : Math.min(...sizes), median: median(sizes), max: Math.max(0, ...sizes) },
    byKind,
    duringTake: {
      seconds: round(seconds, 1),
      requests: touching.length,
      bytes: Math.round(duringBytes),
      meanBytesPerSec: Math.round(duringBytes / seconds),
      max10sBytesPerSec: Math.round(Math.max(0, ...windows.map((bytes, index) => bytes / (Math.min(10_000, takeStopMs - (takeStartMs + index * 10_000)) / 1000)))),
      maxBurstBytesPerSec: Math.round(Math.max(0, ...seconds1.map((bytes, index) => bytes / (Math.min(1000, takeStopMs - (takeStartMs + index * 1000)) / 1000)))),
      largestRequest: largest ? { bytes: largest.bytes!, ms: Math.round(largest.endMs - largest.startMs), bytesPerSec: Math.round(largest.bytes! / Math.max(0.001, (largest.endMs - largest.startMs) / 1000)) } : null,
      maxConcurrent,
      activeWindowShare: round(windows.filter((bytes) => bytes > 0).length / windows.length, 2),
    },
    afterTake: { drainSec: round(drainSec, 1), requests: after.length, bytes: Math.round(afterBytes), meanBytesPerSec: drainSec > 0 ? Math.round(afterBytes / drainSec) : 0 },
  };
}

// ---- the page: picture continuity, capture settings and the call's encoders ----

export interface FrameGapStats {
  /** Callbacks of `requestVideoFrameCallback` in the window (a loaded page may skip some frames; `presented` is the browser's own count). */
  frames: number;
  presented: number;
  maxGapMs: number;
  /** Gaps between two shown frames, longer than 1 s and 0.5 s (the stall at the end of the window counts as one). */
  gapsOver1s: number;
  gapsOver500ms: number;
  /** The longest gaps, `atSec` from the start of the window. */
  worst: { atSec: number; ms: number }[];
  /** Times the stage replaced the element (a tile that is rebuilt re-attaches the loop). */
  elementChanges: number;
  /** The selector had no element at the end. */
  missing: boolean;
}

export interface CaptureSetting {
  source: "camera" | "microphone" | "screen";
  live: boolean;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  displaySurface: string | null;
}

export interface RtcVideoStats {
  direction: "out" | "in";
  contentType: string | null;
  rid: string | null;
  /** Identifies the stream between two readings. */
  ssrc: number | null;
  width: number | null;
  height: number | null;
  framesPerSecond: number | null;
  /** The encoder or decoder implementation Chrome chose (`libvpx`, `OpenH264`, `VideoToolbox`, `ExternalDecoder`...). */
  codecImplementation: string | null;
  /** Why the encoder lowered resolution or rate (`none`, `cpu`, `bandwidth`, `other`) and for how long (seconds, cumulative). */
  qualityLimitationReason: string | null;
  qualityLimitationDurations: Record<string, number> | null;
  framesProcessed: number | null;
  /** Cumulative seconds the encoder (out) or decoder (in) spent. */
  totalProcessingSec: number | null;
  bytes: number | null;
  targetBitrate: number | null;
  freezeCount: number | null;
  framesDropped: number | null;
}

export interface ProbeReading {
  frames: Record<string, FrameGapStats>;
  captures: CaptureSetting[];
}

/**
 * Installed in every page before the app (`SeatOptions.init`; it must stay self-contained, Playwright sends its source to the page).
 * Defines `window.__load`:
 *  - `watch(name, selector)`: a `requestVideoFrameCallback` loop on the video that the selector finds; it follows the element when the stage
 *    replaces it, and the gap between two shown frames is counted across the swap;
 *  - `begin()` / `end()`: the window the gaps are counted in;
 *  - `captures()`: the settings of the camera, microphone and screen tracks the app opened;
 *  - `rtc()`: the encoders and decoders of the call, from `getStats` of every peer connection.
 */
export function installLoadProbes(): void {
  interface Watcher {
    selector: string;
    el: HTMLVideoElement | null;
    generation: number;
    last: number;
    started: number;
    active: boolean;
    frames: number;
    presentedFirst: number | null;
    presentedLast: number;
    maxGap: number;
    over1s: number;
    over500ms: number;
    worst: { at: number; ms: number }[];
    changes: number;
  }
  interface Captured {
    source: "camera" | "microphone" | "screen";
    track: MediaStreamTrack;
  }
  if (window.__load) return;
  const watchers = new Map<string, Watcher>();
  const captured: Captured[] = [];
  const peers: RTCPeerConnection[] = [];

  const media = navigator.mediaDevices;
  if (media) {
    const userMedia = media.getUserMedia.bind(media);
    media.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      const stream = await userMedia(constraints);
      for (const track of stream.getTracks()) captured.push({ source: track.kind === "audio" ? "microphone" : "camera", track });
      return stream;
    };
    const displayMedia = media.getDisplayMedia.bind(media);
    media.getDisplayMedia = async (options?: DisplayMediaStreamOptions) => {
      const stream = await displayMedia(options);
      for (const track of stream.getVideoTracks()) captured.push({ source: "screen", track });
      return stream;
    };
  }
  const NativePeer = window.RTCPeerConnection;
  if (NativePeer) {
    class TrackedPeer extends NativePeer {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        peers.push(this);
      }
    }
    window.RTCPeerConnection = TrackedPeer;
  }

  const onFrame = (watcher: Watcher, now: number, presented: number): void => {
    if (!watcher.active) return;
    const gap = now - watcher.last;
    watcher.last = now;
    watcher.frames += 1;
    watcher.presentedFirst ??= presented;
    watcher.presentedLast = presented;
    if (gap > watcher.maxGap) watcher.maxGap = gap;
    if (gap > 1000) watcher.over1s += 1;
    if (gap > 500) {
      watcher.over500ms += 1;
      watcher.worst.push({ at: now - watcher.started, ms: gap });
      watcher.worst.sort((a, b) => b.ms - a.ms);
      watcher.worst.length = Math.min(watcher.worst.length, 8);
    }
  };
  const follow = (watcher: Watcher): void => {
    const el = document.querySelector<HTMLVideoElement>(watcher.selector);
    if (el === watcher.el) return;
    if (watcher.el && el) watcher.changes += 1;
    watcher.el = el;
    watcher.generation += 1;
    if (!el || !("requestVideoFrameCallback" in el)) return;
    const generation = watcher.generation;
    const loop = (now: number, metadata: VideoFrameCallbackMetadata): void => {
      if (watcher.generation !== generation) return;
      onFrame(watcher, now, metadata.presentedFrames);
      el.requestVideoFrameCallback(loop);
    };
    el.requestVideoFrameCallback(loop);
  };
  window.setInterval(() => watchers.forEach(follow), 250);

  const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  window.__load = {
    watch(name: string, selector: string): void {
      const watcher: Watcher = { selector, el: null, generation: 0, last: 0, started: 0, active: false, frames: 0, presentedFirst: null, presentedLast: 0, maxGap: 0, over1s: 0, over500ms: 0, worst: [], changes: 0 };
      watchers.set(name, watcher);
      follow(watcher);
    },
    begin(): void {
      const now = performance.now();
      for (const watcher of watchers.values()) {
        Object.assign(watcher, { active: true, last: now, started: now, frames: 0, presentedFirst: null, presentedLast: 0, maxGap: 0, over1s: 0, over500ms: 0, worst: [], changes: 0 });
      }
    },
    end(): Record<string, FrameGapStats> {
      const now = performance.now();
      const out: Record<string, FrameGapStats> = {};
      for (const [name, watcher] of watchers) {
        follow(watcher);
        // a picture that stopped before the end of the window has a last gap that no frame closed
        const tail = now - watcher.last;
        if (tail > watcher.maxGap) watcher.maxGap = tail;
        if (tail > 1000) watcher.over1s += 1;
        if (tail > 500) watcher.over500ms += 1;
        watcher.active = false;
        out[name] = {
          frames: watcher.frames,
          presented: watcher.presentedFirst === null ? 0 : watcher.presentedLast - watcher.presentedFirst + 1,
          maxGapMs: Math.round(watcher.maxGap),
          gapsOver1s: watcher.over1s,
          gapsOver500ms: watcher.over500ms,
          worst: watcher.worst.map((gap) => ({ atSec: Math.round(gap.at / 100) / 10, ms: Math.round(gap.ms) })),
          elementChanges: watcher.changes,
          missing: watcher.el === null,
        };
      }
      return out;
    },
    captures(): CaptureSetting[] {
      return captured.map(({ source, track }) => {
        const settings = track.getSettings() as MediaTrackSettings & { displaySurface?: string };
        return { source, live: track.readyState === "live", width: number(settings.width), height: number(settings.height), frameRate: number(settings.frameRate), displaySurface: text(settings.displaySurface) };
      });
    },
    async rtc(): Promise<RtcVideoStats[]> {
      const out: RtcVideoStats[] = [];
      for (const peer of peers) {
        if (peer.connectionState === "closed") continue;
        const report = await peer.getStats();
        report.forEach((raw: Record<string, unknown>) => {
          if (raw.kind !== "video" || (raw.type !== "outbound-rtp" && raw.type !== "inbound-rtp")) return;
          const outbound = raw.type === "outbound-rtp";
          out.push({
            direction: outbound ? "out" : "in",
            contentType: text(raw.contentType),
            rid: text(raw.rid),
            ssrc: number(raw.ssrc),
            width: number(raw.frameWidth),
            height: number(raw.frameHeight),
            framesPerSecond: number(raw.framesPerSecond),
            codecImplementation: text(outbound ? raw.encoderImplementation : raw.decoderImplementation),
            qualityLimitationReason: text(raw.qualityLimitationReason),
            qualityLimitationDurations: (raw.qualityLimitationDurations as Record<string, number> | undefined) ?? null,
            framesProcessed: number(outbound ? raw.framesEncoded : raw.framesDecoded),
            totalProcessingSec: number(outbound ? raw.totalEncodeTime : raw.totalDecodeTime),
            bytes: number(outbound ? raw.bytesSent : raw.bytesReceived),
            targetBitrate: number(raw.targetBitrate),
            freezeCount: number(raw.freezeCount),
            framesDropped: number(raw.framesDropped),
          });
        });
      }
      return out;
    },
  };
}

interface LoadApi {
  watch(name: string, selector: string): void;
  begin(): void;
  end(): Record<string, FrameGapStats>;
  captures(): CaptureSetting[];
  rtc(): Promise<RtcVideoStats[]>;
}

declare global {
  interface Window {
    /** Defined by `installLoadProbes`; a page without it fails the calls below with a TypeError. */
    __load?: LoadApi;
  }
}

/** Starts a frame-gap watcher in the page (see `installLoadProbes`). */
export const watchVideo = (page: Page, name: string, selector: string): Promise<void> => page.evaluate(([n, s]) => window.__load!.watch(n!, s!), [name, selector]);

/** Opens the window that the gaps between shown frames are counted in. */
export const beginFrameWindow = (page: Page): Promise<void> => page.evaluate(() => window.__load!.begin());

/** Closes the window and returns what each watcher saw. */
export const endFrameWindow = (page: Page): Promise<Record<string, FrameGapStats>> => page.evaluate(() => window.__load!.end());

/** The settings of the camera, microphone and screen tracks the page has opened. */
export const readCaptures = (page: Page): Promise<CaptureSetting[]> => page.evaluate(() => window.__load!.captures());

/** The call's encoders and decoders, from `getStats` of every peer connection of the page. */
export const readRtc = (page: Page): Promise<RtcVideoStats[]> => page.evaluate(() => window.__load!.rtc());

// ---- the recorded files ----

export interface FileProbe {
  file: string;
  bytes: number;
  formatName: string;
  durationSec: number;
  codec: string | null;
  width: number | null;
  height: number | null;
  avgFps: number | null;
  /** Mean bitrate of the file, bit/s. */
  bitrate: number;
  /** Video files: the frames' timestamps, `intervals` of tests/support/media-stats.ts (rate the recording really had, its longest gap). */
  frames: { count: number; fps: number; maxGapMs: number; p95GapMs: number; gapsOver500ms: number } | null;
}

const fraction = (value: string | undefined): number | null => {
  const [numerator, denominator] = (value ?? "").split("/").map(Number);
  return numerator !== undefined && denominator && denominator > 0 ? round(numerator / denominator, 2) : null;
};

/** ffprobe of one recorded file: container, duration, the first stream's codec and size, and for a video the intervals between its frames. */
export function probeFile(file: string, kind: string): FileProbe {
  const json = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_entries", "format=format_name,duration,size:stream=codec_type,codec_name,width,height,avg_frame_rate", file]).toString(),
  ) as { format: { format_name: string; duration: string; size: string }; streams: { codec_type: string; codec_name: string; width?: number; height?: number; avg_frame_rate?: string }[] };
  const wanted = kind === "audio" ? "audio" : "video";
  const stream = json.streams.find((candidate) => candidate.codec_type === wanted);
  const durationSec = Number(json.format.duration);
  const bytes = statSync(file).size;
  const frames = wanted === "video" ? intervals(file) : null;
  return {
    file,
    bytes,
    formatName: json.format.format_name,
    durationSec: round(durationSec, 2),
    codec: stream?.codec_name ?? null,
    width: stream?.width ?? null,
    height: stream?.height ?? null,
    avgFps: fraction(stream?.avg_frame_rate),
    bitrate: durationSec > 0 ? Math.round((bytes * 8) / durationSec) : 0,
    frames: frames ? { count: frames.frames, fps: round(frames.fps, 2), maxGapMs: Math.round(frames.maxMs), p95GapMs: Math.round(frames.p95Ms), gapsOver500ms: frames.gaps.length } : null,
  };
}

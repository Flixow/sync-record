import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import type { JobRecord, ProjectFile } from "../../src/shared/project.js";
import { round } from "../support/media-stats.js";
import {
  CpuSampler,
  PageCpu,
  UploadLog,
  beginFrameWindow,
  browserCgroups,
  cgroupSection,
  cpuWindow,
  endFrameWindow,
  installLoadProbes,
  pageCpuDelta,
  probeFile,
  quietTracing,
  readCaptures,
  readRtc,
  summariseUploads,
  watchVideo,
  withScreen,
  type CgroupSection,
  type CpuInterval,
  type FileProbe,
  type FrameGapStats,
  type RtcVideoStats,
  type UploadSummary,
} from "../support/participant-load.js";
import {
  RoomHarness,
  collectorCall,
  credentialsOf,
  endSession,
  expectCallTiles,
  joinCall,
  launchE2EBrowser,
  logGraphicsRenderer,
  openPanel,
  pidOf,
  prepareRecorder,
  readManifest,
  removeE2EData,
  shareScreen,
  startTakeTimed,
  stopTake,
  trackFile,
  type CollectorAnswer,
} from "../support/room-e2e.js";

// What a recording call costs the two participants' machines, before and after a change: two people in two browser contexts with fake
// camera, microphone and screen, a take of E2E_LOAD_MINUTES minutes with the host sharing a screen, then the
// uploads, the end of the session and the post-production's conform of the result. Not a gate: it runs only with E2E_LOAD_MINUTES set, so the
// normal suite does not see it. It measures four things and writes them as one JSON file (E2E_LOAD_OUT) and a table on stdout:
//   1. cpu        browser CPU per process type (SystemInfo.getProcessInfo): at the start of the take, every 30 s, at its stop and after the drain
//   2. uploads    every upload PUT of each page: sizes, bytes per second over 10 s windows, bursts, the drain after the take
//   3. continuity the gaps between shown frames (requestVideoFrameCallback) of the own camera and of the other participant's pictures
//   4. integrity  the tracks of the manifest, ffprobe of every file, the conform job's duration checks
// The two participants share one browser (as in every spec), so the CPU figures are those of both. The spec imports only tests/support and
// src/shared, so it runs unchanged on any commit. See "Participant load" in the README for the command.
//
// Environment (besides the harness's own: E2E_CDP_URL, E2E_PORT, E2E_DATA_DIR, LIVEKIT_E2E_BIN, LIVEKIT_E2E_PORT, E2E_KEEP_DATA):
//   E2E_LOAD_MINUTES  length of the take in minutes (required; at least 10 for a real run, 1 is a smoke test)
//   E2E_LOAD_OUT      where the JSON summary goes (default: the test's output folder)
//   E2E_LOAD_STUDIO   `on`: the studio look is on for both participants (default: off, see below)
//   E2E_LOAD_SCREEN   `off`: the host shares no screen (default: shared before the take and for all of it)
//   E2E_LOAD_SCREEN_SIZE  WIDTHxHEIGHT of the host's fake screen (default 3600x2338)
//
// The studio look is off by default. It runs a segmentation model on the CPU for each camera picture; on a machine that is busy with other work
// (the shared VPS this was written on, load average 15 to 70 on 12 cores) the studio falls back to the plain call within seconds (level
// `call-off`, listed in `cpu.studioLevels`) and records no studio track, so a run with it on measures how soon it gave up rather than what it
// costs. On a machine with room to spare, `E2E_LOAD_STUDIO=on` measures the studio as well.

const MINUTES = Number(process.env.E2E_LOAD_MINUTES ?? 0);
const STUDIO = process.env.E2E_LOAD_STUDIO === "on";
const SCREEN = process.env.E2E_LOAD_SCREEN !== "off";
/** The size of the fake screen the host shares; the default is the Retina screen of the case this measures (3600x2338). */
const SCREEN_SIZE = ((value) => ({ width: Number(value.split("x")[0]), height: Number(value.split("x")[1]) }))(process.env.E2E_LOAD_SCREEN_SIZE ?? "3600x2338");
const SAMPLE_MS = 30_000;
const CALL_ONLY_MS = 20_000;
const DRAIN_TIMEOUT_MS = 30 * 60_000;
const CONFORM_TIMEOUT_MS = 60 * 60_000;

test.skip(!(MINUTES > 0), "a measurement, run on demand (E2E_LOAD_MINUTES=10)");
test.setTimeout((MINUTES + 30) * 60_000);

let browser: Browser;
let rooms: RoomHarness;

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
});
test.afterAll(async () => {
  await browser?.close();
  await removeE2EData();
});
test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});
test.afterEach(async () => {
  await rooms.finish();
});

/** What a person's page has to show for each of the two seats. */
type Side = "host" | "guest";

/** One recorded file: what the manifest says about the track and what ffprobe finds in the file. */
interface TrackRow extends FileProbe {
  participant: string;
  kind: string;
  segment: number;
  take: number | null;
  mime: string;
  endReason: string | null;
  recorderSettings: Record<string, number | string | boolean | null>;
}

interface ConformRow {
  jobStatus: string;
  projectStatus: string;
  error: string | null;
  wallSec: number;
  stageMs: Record<string, number> | null;
  projectDurationSec: number;
  checks: number;
  outOfTolerance: string[];
}

interface CpuSection {
  /** Browser CPU over the take, per process type, both participants' processes together. */
  duringTake: CpuInterval;
  callOnlyBeforeTake: CpuInterval;
  drainAfterTake: CpuInterval;
  /** `wallSec` is the length of the interval: the last one is the short remainder between the last tick and the stop, whose `cores` is noise. */
  every30s: { to: string; wallSec: number; cores: number; coresByType: Record<string, number>; hostCores: number; load1: number }[];
  /** Renderer CPU of each page over the take: `ThreadTime` is its main thread's CPU seconds, `TaskDuration` the main thread's busy time, `ScriptDuration` the time in script. */
  perPage: Record<Side, Record<string, number>>;
  studioLevels: string[];
}

interface UploadSection {
  perPage: Record<Side, UploadSummary>;
  /** From the stop click until the recording panel showed every recording of the page as uploaded. */
  drainUntilPanelCompleteSec: Record<Side, number>;
  endSessionSec: number;
}

/** Bytes as KiB/MiB for the table. */
function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MiB` : `${(bytes / 1024).toFixed(1)} KiB`;
}

/** The recording panel shows every recording of the page as uploaded completely; resolves with the time that was reached. */
async function untilUploaded(page: Page): Promise<number> {
  await openPanel(page, "recording");
  await expect(page.locator('[data-testid^="local-"][data-complete]').first()).toBeVisible();
  await expect(page.locator('[data-testid^="local-"][data-complete="false"]')).toHaveCount(0, { timeout: DRAIN_TIMEOUT_MS });
  return Date.now();
}

/** The collector's answer to a job request is the job (`JobRecord`). */
const jobOf = (answer: CollectorAnswer): JobRecord => answer.body as unknown as JobRecord;

/** The streams of two readings of one page's peer connections, paired by SSRC: what the encoders and decoders did in between. */
function rtcChange(first: RtcVideoStats[], last: RtcVideoStats[], wallSec: number): Record<string, unknown>[] {
  return last.filter((now) => (now.framesProcessed ?? 0) > 0).map((now) => {
    const before = first.find((candidate) => candidate.ssrc !== null && candidate.ssrc === now.ssrc);
    const seconds = (now.totalProcessingSec ?? 0) - (before?.totalProcessingSec ?? 0);
    const limited = Object.fromEntries(Object.entries(now.qualityLimitationDurations ?? {}).map(([reason, sec]) => [reason, round(sec - (before?.qualityLimitationDurations?.[reason] ?? 0), 1)]));
    return {
      direction: now.direction,
      contentType: now.contentType,
      rid: now.rid,
      resolution: now.width && now.height ? `${now.width}x${now.height}` : null,
      fps: now.framesPerSecond,
      implementation: now.codecImplementation,
      limitationNow: now.qualityLimitationReason,
      limitedSec: limited,
      /** Cores the encoder (out) or decoder (in) used over the take. */
      processingCores: round(seconds / wallSec, 3),
      framesProcessed: (now.framesProcessed ?? 0) - (before?.framesProcessed ?? 0),
      kbitPerSec: typeof before?.bytes === "number" && now.bytes !== null ? round(((now.bytes - before.bytes) * 8) / wallSec / 1000, 0) : null,
      freezeCount: now.freezeCount,
      framesDropped: now.framesDropped,
    };
  });
}

test(`two participants record a ${MINUTES} minute take`, async () => {
  const meta = {
    minutesRequested: MINUTES,
    studio: STUDIO,
    screen: SCREEN,
    startedAt: new Date().toISOString(),
    commit: execFileSync("git", ["rev-parse", "HEAD"]).toString().trim(),
    cpus: cpus().length,
    loadAtStart: loadavg().map((value) => round(value, 2)),
    browserVersion: browser.version(),
    graphics: await logGraphicsRenderer(browser),
  };
  const cpu = await CpuSampler.open(browser);

  // ---- two participants in the call ----
  const hostSeat = await rooms.createSession("Hanna", "en", { init: [installLoadProbes], browser: withScreen(browser, SCREEN_SIZE) });
  const { sessionId, page: host } = hostSeat;
  const guest = (await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { init: [installLoadProbes] })).page;
  const list = [host, guest];
  // The harness records a trace with screenshots; its screencast would load the pages being measured, so only the actions are traced.
  for (const page of list) await quietTracing(page.context());
  const logs: Record<Side, UploadLog> = { host: new UploadLog("host", host), guest: new UploadLog("guest", guest) };
  for (const page of list) await prepareRecorder(page);
  for (const page of list) await joinCall(page);
  await expectCallTiles(list, 2);

  const hostId = pidOf(1, "Hanna");
  const guestId = pidOf(2, "Bartek");
  expect((await credentialsOf(host, sessionId)).participantId).toBe(hostId);
  expect((await credentialsOf(guest, sessionId)).participantId).toBe(guestId);

  // ---- the studio look, which the host chooses for the room and each person sits in ----
  if (STUDIO) {
    await host.getByTestId("call-studio").click();
    await host.getByTestId("studio-loft").click();
    await expect(host.getByTestId("studio-loft")).toHaveAttribute("aria-checked", "true");
    await host.getByTestId("studio-seat-3").click();
    await expect(host.getByTestId("studio-seat-3")).toHaveAttribute("aria-checked", "true");
    await guest.getByTestId("call-studio").click();
    await guest.getByTestId("studio-seat-5").click();
    await expect(guest.getByTestId("studio-seat-5")).toHaveAttribute("aria-checked", "true");
    for (const page of list) await expect(page.getByTestId("studio-state")).toContainText(/studio is on/i, { timeout: 120_000 });
    for (const page of list) await page.keyboard.press("Escape");
  }

  // ---- the host's screen, shared before the take so the take records it from the start ----
  if (SCREEN) {
    await shareScreen(host);
    await expect(guest.getByTestId(`call-tile-screen-${hostId}`)).toHaveAttribute("data-video", "true", { timeout: 30_000 });
  }

  // ---- the pictures to watch: each page's own camera preview and the other participant's camera (and the shared screen on the guest's page) ----
  const tile = (kind: "camera" | "screen", id: string): string => `[data-testid="call-tile-${kind}-${id}"] video`;
  await watchVideo(host, "ownCamera", tile("camera", hostId));
  await watchVideo(host, "remoteCamera", tile("camera", guestId));
  await watchVideo(guest, "ownCamera", tile("camera", guestId));
  await watchVideo(guest, "remoteCamera", tile("camera", hostId));
  if (SCREEN) await watchVideo(guest, "remoteScreen", tile("screen", hostId));
  const pageCpu: Record<Side, PageCpu> = { host: await PageCpu.open(host), guest: await PageCpu.open(guest) };
  const keepGridVisible = async (): Promise<void> => {
    // the call only subscribes to pictures that are on screen
    for (const page of list) await page.getByTestId("call-grid").scrollIntoViewIfNeeded().catch(() => undefined);
  };
  await keepGridVisible();

  // ---- the call alone: what it costs before anything records ----
  await cpu.sample("callStart");
  await host.waitForTimeout(CALL_ONLY_MS);
  await cpu.sample("callEnd");

  // ---- the take ----
  const takeStartLatencyMs = await startTakeTimed(host, list, "load");
  await keepGridVisible();
  const takeStartMs = Date.now();
  const startReadings: Record<Side, Record<string, number>> = { host: await pageCpu.host.read(), guest: await pageCpu.guest.read() };
  const takeStartSample = await cpu.sample("takeStart");
  const cgroupsAtTakeStart = browserCgroups(takeStartSample.processes);
  const takeStartIndex = cpu.samples.length - 1;
  for (const page of list) await beginFrameWindow(page);
  const rtcStart: Record<Side, RtcVideoStats[]> = { host: await readRtc(host), guest: await readRtc(guest) };
  const studioLevels: string[] = [];
  const readStudio = async (): Promise<void> => {
    if (!STUDIO) return;
    const levels = await Promise.all(list.map((page) => page.getByTestId("studio-state").getAttribute("data-level")));
    studioLevels.push(`t+${Math.round((Date.now() - takeStartMs) / 1000)}s host:${levels[0]} guest:${levels[1]}`);
  };
  await readStudio();
  const endAt = takeStartMs + MINUTES * 60_000;
  for (let tick = 1; Date.now() < endAt; tick++) {
    const wait = Math.min(takeStartMs + tick * SAMPLE_MS, endAt) - Date.now();
    if (wait > 0) await host.waitForTimeout(wait);
    await keepGridVisible();
    await cpu.sample(`t+${Math.round((Date.now() - takeStartMs) / 1000)}s`);
    await readStudio();
  }
  const takeStopMs = Date.now();
  const takeStopSample = await cpu.sample("takeStop");
  const cgroups = cgroupSection(cgroupsAtTakeStart, browserCgroups(takeStopSample.processes));
  const takeStopIndex = cpu.samples.length - 1;
  const stopReadings: Record<Side, Record<string, number>> = { host: await pageCpu.host.read(), guest: await pageCpu.guest.read() };
  const frames: Record<Side, Record<string, FrameGapStats>> = { host: await endFrameWindow(host), guest: await endFrameWindow(guest) };
  const rtcStop: Record<Side, RtcVideoStats[]> = { host: await readRtc(host), guest: await readRtc(guest) };
  const captures = { host: await readCaptures(host), guest: await readCaptures(guest) };
  const takeSec = (takeStopMs - takeStartMs) / 1000;

  // ---- stop, and everything that was held back goes out ----
  await stopTake(host);
  const drainedAt = await Promise.all(list.map(untilUploaded));
  await cpu.sample("afterDrain");
  await Promise.all([logs.host.settle(), logs.guest.settle()]);

  const endClicked = Date.now();
  await endSession(host, [guest]);
  const endSessionSec = (Date.now() - endClicked) / 1000;
  await Promise.all([logs.host.settle(), logs.guest.settle()]);

  // ---- measurement 1: CPU ----
  const during = cpuWindow(cpu.samples, takeStartIndex, takeStopIndex);
  const cpuSection: CpuSection = {
    duringTake: during.total,
    callOnlyBeforeTake: cpuWindow(cpu.samples, 0, 1).total,
    drainAfterTake: cpuWindow(cpu.samples, takeStopIndex, cpu.samples.length - 1).total,
    every30s: during.series.map((part) => ({ to: part.toLabel, wallSec: part.wallSec, cores: part.cores, coresByType: part.coresByType, hostCores: part.hostCores, load1: part.load1 })),
    perPage: { host: pageCpuDelta(startReadings.host, stopReadings.host), guest: pageCpuDelta(startReadings.guest, stopReadings.guest) },
    studioLevels,
  };

  // ---- measurement 2: uploads ----
  const uploadSection: UploadSection = {
    perPage: { host: summariseUploads(logs.host.entries, takeStartMs, takeStopMs), guest: summariseUploads(logs.guest.entries, takeStartMs, takeStopMs) },
    drainUntilPanelCompleteSec: { host: round((drainedAt[0]! - takeStopMs) / 1000, 1), guest: round((drainedAt[1]! - takeStopMs) / 1000, 1) },
    endSessionSec: round(endSessionSec, 1),
  };
  const declared = { host: [...logs.host.declared.values()], guest: [...logs.guest.declared.values()] };

  // ---- measurement 3: continuity of the pictures (frames), what was captured and what the call's encoders did (rtc) ----
  const rtc = { host: rtcChange(rtcStart.host, rtcStop.host, takeSec), guest: rtcChange(rtcStart.guest, rtcStop.guest, takeSec) };

  // ---- measurement 4: integrity of what was recorded ----
  const manifest = await readManifest(sessionId);
  const tracks: TrackRow[] = [];
  const bad: string[] = [];
  for (const participant of manifest.participants) {
    for (const track of participant.tracks) {
      const label = `${participant.displayName} ${track.kind} #${track.segment}`;
      if (track.status !== "ok" || !track.file) {
        bad.push(`${label}: status ${track.status}, file ${track.file}`);
        continue;
      }
      const probe = probeFile(trackFile(sessionId, participant, track), track.kind);
      tracks.push({ ...probe, participant: participant.displayName, kind: track.kind, segment: track.segment, take: track.take ?? null, mime: track.mime, endReason: track.endReason, recorderSettings: track.settings });
      // A track that recorded the take is as long as the take (the recorders start a moment before the badge shows and end with the stop);
      // a studio track may be shorter, it only covers the time the studio had a picture.
      if (track.kind !== "studio" && (probe.durationSec < takeSec * 0.95 || probe.durationSec > takeSec + 90)) bad.push(`${label}: ${probe.durationSec} s for a take of ${round(takeSec)} s`);
      if (track.kind === "studio" && probe.durationSec <= 0) bad.push(`${label}: empty`);
    }
  }
  // The studio tracks are not required: the studio falls back to the plain call under load (`studioLevels`), and then records none.
  const wanted: Record<string, string[]> = { Hanna: ["audio", "camera", ...(SCREEN ? ["screen"] : [])], Bartek: ["audio", "camera"] };
  for (const [name, kinds] of Object.entries(wanted)) {
    const own = manifest.participants.find((participant) => participant.displayName === name)?.tracks.map((track) => String(track.kind)) ?? [];
    for (const kind of kinds) if (!own.includes(kind)) bad.push(`${name} has no ${kind} track`);
  }

  // the project and its conform, through the API the project page uses, as the host
  const { participantToken: token } = await credentialsOf(host, sessionId);
  const created = await collectorCall(token, sessionId, "POST", "/project", {});
  expect(created.status, `POST /project ${JSON.stringify(created.body)}`).toBe(201);
  const queued = await collectorCall(token, sessionId, "POST", "/project/jobs", { kind: "conform" });
  expect(queued.status, `POST /project/jobs ${JSON.stringify(queued.body)}`).toBe(202);
  let job = jobOf(queued);
  await expect
    .poll(
      async () => {
        job = jobOf(await collectorCall(token, sessionId, "GET", `/project/jobs/${job.id}`));
        return job.status;
      },
      { timeout: CONFORM_TIMEOUT_MS, intervals: [5000], message: "the conform job ends" },
    )
    .toMatch(/^(done|failed|canceled)$/);
  const project = ((await collectorCall(token, sessionId, "GET", "/project")).body as unknown as { project: ProjectFile }).project;
  const checks = (job.result?.checks ?? []) as { file: string; expectedSec: number; actualSec: number; inTolerance: boolean }[];
  const conform: ConformRow = {
    jobStatus: job.status,
    projectStatus: project.conform.status,
    error: job.error,
    wallSec: round(Number(job.result?.wallMs ?? 0) / 1000, 1),
    stageMs: job.stageMs ?? null,
    projectDurationSec: round(project.durationMs / 1000, 2),
    checks: checks.length,
    outOfTolerance: checks.filter((check) => !check.inTolerance).map((check) => `${check.file}: expected ${check.expectedSec} s, got ${check.actualSec} s`),
  };
  if (job.status !== "done" || project.conform.status !== "done") bad.push(`conform ${job.status}/${project.conform.status}: ${job.error}`);
  if (checks.length === 0) bad.push("the conform job reported no duration checks");
  if (conform.outOfTolerance.length > 0) bad.push("conform duration checks out of tolerance");
  if (conform.projectDurationSec < takeSec * 0.95 || conform.projectDurationSec > takeSec + 120) bad.push(`project length ${conform.projectDurationSec} s for a take of ${round(takeSec)} s`);
  const integrity = { ok: bad.length === 0, problems: bad };

  await cpu.close();
  await Promise.all([pageCpu.host.close(), pageCpu.guest.close()]);

  // ---- the report ----
  const summary = {
    ...meta,
    endedAt: new Date().toISOString(),
    loadAtEnd: loadavg().map((value) => round(value, 2)),
    /** The control groups that hold the browser's processes: their CPU quotas (what each took of the take, as a share of its enforcement periods that ended throttled) and memory. A quota that held the browser back makes the CPU numbers a measurement of the quota. */
    cgroups,
    takeSec: round(takeSec, 1),
    takeStartLatencyMs,
    cpu: cpuSection,
    uploads: uploadSection,
    declaredTracks: declared,
    continuity: frames,
    captureSettings: captures,
    rtc,
    tracks,
    conform,
    integrity,
    pageErrors: rooms.uncaughtErrors,
  };
  const out = process.env.E2E_LOAD_OUT ?? test.info().outputPath("participant-load.json");
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2) + "\n");
  console.log(table({ ...summary, out }));

  // The run is only a measurement when the pictures it watched existed and everything it recorded is whole.
  for (const side of ["host", "guest"] as const) {
    expect(frames[side].ownCamera?.frames, `${side}: frames of the own camera preview`).toBeGreaterThan(0);
    expect(frames[side].remoteCamera?.frames, `${side}: frames of the other participant's camera`).toBeGreaterThan(0);
  }
  expect(bad, "integrity").toEqual([]);
});

interface TableInput {
  out: string;
  commit: string;
  takeSec: number;
  loadAtStart: number[];
  loadAtEnd: number[];
  cgroups: CgroupSection;
  cpu: CpuSection;
  uploads: UploadSection;
  continuity: Record<Side, Record<string, FrameGapStats>>;
  tracks: TrackRow[];
  conform: ConformRow;
  integrity: { ok: boolean; problems: string[] };
  pageErrors: readonly string[];
}

/** The compact table of one run, for the console and the log. */
function table(run: TableInput): string {
  const sides: Side[] = ["host", "guest"];
  const taken = run.cpu.duringTake;
  const quotas = run.cgroups.throttledDuringTake.map(
    (group) => `${group.cpuLimits[0]?.split(": ")[1]} on ${Object.entries(group.processTypes).map(([type, count]) => `${count} ${type}`).join(", ")}, throttled in ${Math.round(group.throttledShare * 100)}% of ${group.periods} periods (${group.throttledSec} s)`,
  );
  const memory = run.cgroups.atTakeStop.map((group) => `${group.memoryPeakMiB ?? "?"} MiB peak of ${group.memoryMaxMiB ?? "unlimited"}, swap peak ${group.swapPeakMiB ?? "?"} MiB`);
  const lines = [
    `PARTICIPANT LOAD  take ${MINUTES} min (${run.takeSec} s measured), studio ${STUDIO ? "on" : "off"}, screen ${SCREEN ? `shared, ${SCREEN_SIZE.width}x${SCREEN_SIZE.height}` : "off"}, commit ${run.commit.slice(0, 9)}, load ${run.loadAtStart[0]} -> ${run.loadAtEnd[0]}`,
    `          cpu quota ${quotas.join("; ") || "none"}; browser memory ${memory.join("; ") || "?"}`,
    `1 CPU     browser ${taken.cores} cores over the take (call alone ${run.cpu.callOnlyBeforeTake.cores}, drain ${run.cpu.drainAfterTake.cores}); machine busy ${taken.hostCores} cores; cpu-s ${Object.entries(taken.cpuSecByType).map(([type, sec]) => `${type} ${sec}`).join(", ")}`,
  ];
  if (run.cgroups.throttledDuringTake.some((group) => group.throttledShare >= 0.1)) {
    lines.push("WARNING   a CPU quota held the browser back: its CPU numbers measure the quota, not the code. Compare CPU only between runs of a browser that no quota binds.");
  }
  for (const side of sides) {
    const part = run.uploads.perPage[side];
    const take = part.duringTake;
    lines.push(
      `2 UPLOAD  ${side}: ${part.requests} PUTs ${size(part.bytes)} (min/median/max ${size(part.sizeBytes.min)}/${size(part.sizeBytes.median)}/${size(part.sizeBytes.max)}); take: ${take.requests} PUTs ${size(take.bytes)}, ${size(take.meanBytesPerSec)}/s mean, ${size(take.max10sBytesPerSec)}/s max over 10 s, burst ${size(take.maxBurstBytesPerSec)}/s, ${take.maxConcurrent} at once; drain ${part.afterTake.drainSec} s (panel ${run.uploads.drainUntilPanelCompleteSec[side]} s) at ${size(part.afterTake.meanBytesPerSec)}/s`,
    );
  }
  for (const side of sides) {
    lines.push(`3 FRAMES  ${side}: ${Object.entries(run.continuity[side]).map(([name, stats]) => `${name} ${stats.frames} frames, max gap ${stats.maxGapMs} ms, ${stats.gapsOver1s} over 1 s`).join("; ")}`);
  }
  lines.push(`4 FILES   ${run.tracks.map((track) => `${track.participant}/${track.kind} ${track.codec}${track.width ? ` ${track.width}x${track.height}` : ""} ${track.durationSec} s`).join("; ")}`);
  lines.push(`          conform ${run.conform.jobStatus} in ${run.conform.wallSec} s, ${run.conform.checks} duration checks; integrity ${run.integrity.ok ? "ok" : "PROBLEMS: " + run.integrity.problems.join(" | ")}; page errors ${run.pageErrors.length}`);
  lines.push(`summary written to ${run.out}`);
  return lines.join("\n");
}

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { type Browser, type CDPSession, type Page, chromium, expect, test } from "@playwright/test";
import {
  FAKE_MEDIA_ARGS,
  RoomHarness,
  endSession,
  expectCallTiles,
  joinCall,
  participantByName,
  prepareRecorder,
  readManifest,
  removeE2EData,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// The load of the studio on the e2e setup (ADR 0001, D17): a call of 2 and of 4, the studio off and on, a take of WINDOW_S seconds.
// It records what the studio must not harm and what it costs: frame intervals of the raw camera recording, model time per frame, main
// thread time and GPU process time. Not a gate: it runs only with STUDIO_MEASURE=1 and writes JSON lines to STUDIO_MEASURE_OUT.
//   STUDIO_MEASURE=1 STUDIO_MEASURE_OUT=out.jsonl E2E_BROWSER_CHANNEL=chrome npx playwright test tests/e2e/studio-load.spec.ts

const WINDOW_S = Number(process.env.STUDIO_WINDOW_S ?? 30);
const WARMUP_S = 6;
const NAMES = ["Hanna", "Bartek", "Celina", "Dorota"];

test.skip(process.env.STUDIO_MEASURE !== "1", "a measurement, run on demand");
test.setTimeout(900_000);

let browser: Browser;
let rooms: RoomHarness;

test.beforeAll(async () => {
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined, args: FAKE_MEDIA_ARGS });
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

interface Intervals {
  frames: number;
  fps: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  /** Frames the camera should have delivered at the median rate and did not (gaps longer than 1.5 x the median count their missing frames). */
  missing: number;
  durationSec: number;
}

/** Frame timestamps of the video stream of a file, from ffprobe, as intervals. */
function intervals(file: string): Intervals {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", file], { maxBuffer: 64 * 1024 * 1024 }).toString();
  const times = out.split("\n").filter(Boolean).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const gaps = times.slice(1).map((time, index) => (time - times[index]!) * 1000);
  const sorted = [...gaps].sort((a, b) => a - b);
  const at = (share: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
  const median = at(0.5);
  const missing = gaps.reduce((sum, gap) => sum + (gap > median * 1.5 ? Math.round(gap / median) - 1 : 0), 0);
  const durationSec = times.length > 1 ? times[times.length - 1]! - times[0]! : 0;
  return { frames: times.length, fps: durationSec > 0 ? (times.length - 1) / durationSec : 0, medianMs: median, p95Ms: at(0.95), maxMs: sorted[sorted.length - 1] ?? 0, missing, durationSec };
}

interface CpuReading {
  taskSec: number;
  atMs: number;
}

async function pageCpu(cdp: CDPSession): Promise<CpuReading> {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const task = metrics.find((metric) => metric.name === "TaskDuration")?.value ?? 0;
  return { taskSec: task, atMs: Date.now() };
}

/** Cumulative CPU seconds per process type of the browser (renderer, gpu, ...). */
async function processCpu(cdp: CDPSession): Promise<Record<string, number>> {
  const { processInfo } = (await cdp.send("SystemInfo.getProcessInfo" as never)) as unknown as { processInfo: { type: string; cpuTime: number }[] };
  const sum: Record<string, number> = {};
  for (const info of processInfo) sum[info.type] = (sum[info.type] ?? 0) + info.cpuTime;
  return sum;
}

const stat = async (page: Page, name: string): Promise<number> => Number((await page.getByTestId("studio-state").getAttribute(`data-${name}`)) ?? "NaN");

for (const people of [2, 4]) {
  for (const studio of [false, true]) {
    test(`${people} people, studio ${studio ? "on" : "off"}`, async () => {
      const hostSeat = await rooms.createSession(NAMES[0]!);
      const { sessionId, page: host } = hostSeat;
      const pages: Page[] = [host];
      for (const name of NAMES.slice(1, people)) pages.push((await rooms.joinAsGuest(hostSeat.invite, name)).page);
      for (const page of pages) await prepareRecorder(page);
      for (const page of pages) await joinCall(page);
      await expectCallTiles(pages, people);

      if (studio) {
        await host.getByTestId("call-studio").click();
        await host.getByTestId("studio-loft").click();
        for (const page of pages) await expect(page.getByTestId("studio-state")).toContainText(/studio is on/i, { timeout: 120_000 });
        await host.keyboard.press("Escape");
      }

      const cdps = await Promise.all(pages.map((page) => page.context().newCDPSession(page)));
      for (const cdp of cdps) await cdp.send("Performance.enable");
      const browserCdp: CDPSession = await browser.newBrowserCDPSession();

      await startTake(host);
      await host.waitForTimeout(WARMUP_S * 1000);
      const before = await Promise.all(cdps.map(pageCpu));
      const processesBefore = await processCpu(browserCdp);
      const started = Date.now();
      const samples: { segMs: number[]; drawMs: number[]; busy: number[]; gapDropped: number[]; levels: string[] } = { segMs: [], drawMs: [], busy: [], gapDropped: [], levels: [] };
      for (let elapsed = 0; elapsed < WINDOW_S; elapsed += 3) {
        await host.waitForTimeout(3000);
        if (!studio) continue;
        for (const page of pages) {
          samples.segMs.push(await stat(page, "segMs"));
          samples.drawMs.push(await stat(page, "drawMs"));
          samples.busy.push(await stat(page, "busy"));
          samples.gapDropped.push(await stat(page, "gapDropped"));
          samples.levels.push((await page.getByTestId("studio-state").getAttribute("data-level")) ?? "");
        }
      }
      const after = await Promise.all(cdps.map(pageCpu));
      const processesAfter = await processCpu(browserCdp);
      const wallSec = (Date.now() - started) / 1000;
      await stopTake(host);
      await endSession(host, pages.slice(1));

      const mean = (values: number[]): number => (values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : NaN);
      const manifest = await readManifest(sessionId);
      const people_: Record<string, { raw: Intervals; studio?: Intervals }> = {};
      for (const name of NAMES.slice(0, people)) {
        const person = participantByName(manifest, name);
        const camera = person.tracks.find((track) => track.kind === "camera")!;
        const studioTrack = person.tracks.find((track) => track.kind === "studio");
        people_[name] = { raw: intervals(trackFile(sessionId, person, camera)), ...(studioTrack ? { studio: intervals(trackFile(sessionId, person, studioTrack)) } : {}) };
      }
      const record = {
        people,
        studio,
        windowSec: wallSec,
        mainThreadBusyPct: before.map((reading, index) => Math.round(((after[index]!.taskSec - reading.taskSec) / ((after[index]!.atMs - reading.atMs) / 1000)) * 1000) / 10),
        gpuProcessCpuPct: Math.round(((processesAfter.gpu ?? 0) - (processesBefore.gpu ?? 0)) / wallSec * 1000) / 10,
        rendererProcessesCpuPct: Math.round(((processesAfter.renderer ?? 0) - (processesBefore.renderer ?? 0)) / wallSec * 1000) / 10,
        browserProcessCpuPct: Math.round(((processesAfter.browser ?? 0) - (processesBefore.browser ?? 0)) / wallSec * 1000) / 10,
        segMsAvg: mean(samples.segMs),
        drawMsAvg: mean(samples.drawMs),
        workerBusyAvg: mean(samples.busy),
        gapDroppedLast: samples.gapDropped.slice(-people),
        levels: [...new Set(samples.levels)],
        recordings: people_,
      };
      console.log("MEASURE " + JSON.stringify(record));
      if (process.env.STUDIO_MEASURE_OUT) appendFileSync(process.env.STUDIO_MEASURE_OUT, JSON.stringify(record) + "\n");
      for (const person of Object.values(people_)) expect(person.raw.frames).toBeGreaterThan(0);
    });
  }
}

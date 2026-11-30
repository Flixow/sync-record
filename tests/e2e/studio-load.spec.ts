import { appendFileSync } from "node:fs";
import { type Browser, type CDPSession, type Page, expect, test } from "@playwright/test";
import { intervals, type Intervals } from "../support/media-stats.js";
import {
  RoomHarness,
  endSession,
  expectCallTiles,
  joinCall,
  launchE2EBrowser,
  logGraphicsRenderer,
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
      await logGraphicsRenderer(browser);

      await startTake(host);
      await host.waitForTimeout(WARMUP_S * 1000);
      const before = await Promise.all(cdps.map(pageCpu));
      const processesBefore = await processCpu(browserCdp);
      const started = Date.now();
      const samples: { segMs: number[]; drawMs: number[]; emitMs: number[]; busy: number[]; gapDropped: number[]; levels: string[] } = { segMs: [], drawMs: [], emitMs: [], busy: [], gapDropped: [], levels: [] };
      /** The level of each person at each sample, "t+<seconds> p<person>:<level>": when a fallback step happened. */
      const levelTimeline: string[] = [];
      for (let elapsed = 0; elapsed < WINDOW_S; elapsed += 3) {
        await host.waitForTimeout(3000);
        if (!studio) continue;
        for (const page of pages) {
          samples.segMs.push(await stat(page, "seg-ms"));
          samples.drawMs.push(await stat(page, "draw-ms"));
          samples.emitMs.push(await stat(page, "emit-ms"));
          samples.busy.push(await stat(page, "busy"));
          samples.gapDropped.push(await stat(page, "gap-dropped"));
          const level = (await page.getByTestId("studio-state").getAttribute("data-level")) ?? "";
          samples.levels.push(level);
          levelTimeline.push(`t+${Math.round((Date.now() - started) / 1000)}s p${pages.indexOf(page)}:${level}`);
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
        processCpuPct: Object.fromEntries(Object.keys(processesAfter).map((type) => [type, Math.round((((processesAfter[type] ?? 0) - (processesBefore[type] ?? 0)) / wallSec) * 1000) / 10])),
        segMsAvg: mean(samples.segMs),
        drawMsAvg: mean(samples.drawMs),
        emitMsAvg: mean(samples.emitMs),
        workerBusyAvg: mean(samples.busy),
        gapDroppedLast: samples.gapDropped.slice(-people),
        levels: [...new Set(samples.levels)],
        levelTimeline,
        takeSecApprox: Math.round(WARMUP_S + wallSec),
        recordings: people_,
      };
      console.log("MEASURE " + JSON.stringify(record));
      if (process.env.STUDIO_MEASURE_OUT) appendFileSync(process.env.STUDIO_MEASURE_OUT, JSON.stringify(record) + "\n");
      for (const person of Object.values(people_)) expect(person.raw.frames).toBeGreaterThan(0);
    });
  }
}

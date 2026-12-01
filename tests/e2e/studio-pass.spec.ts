import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { type Browser, type CDPSession, type Page, chromium, expect, test } from "@playwright/test";
import { type Intervals, frameTimes, intervals, round } from "../support/media-stats.js";
import { openFold, openStep, prepareRecordings } from "../support/project-page.js";
import { fileFlashes, makeSyncCamera, makeSyncMic, measureSync } from "../support/sync-media.js";
import { LOOP_SEC } from "../support/sync-events.js";
import {
  FAKE_MEDIA_ARGS,
  RoomHarness,
  durationSec,
  endSession,
  expectCallTiles,
  joinCall,
  launchE2EBrowser,
  launchOptions,
  logGraphicsRenderer,
  participantByName,
  prepareRecorder,
  readManifest,
  removeE2EData,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// One real pass of the shared studio (ADR 0001, D17 and D18): two people join, the host picks a studio, each takes a seat, one take of
// STUDIO_PASS_TAKE_S seconds, the session ends, the uploads finish, the project is made, the editor opens in the studio look, the preview shows the
// studio picture at several instants, one fragment goes to plain tiles and back, and the whole episode is exported in the studio look and in
// plain tiles. Nothing is synthetic but the camera file and the microphone. Not a gate: it runs only with STUDIO_PASS=1 and prints its numbers as
// one `STUDIO_PASS {json}` line (also appended to STUDIO_PASS_OUT/studio-pass.jsonl). See "Studio pass" in the README.
//
//   STUDIO_PASS=1 STUDIO_PASS_CAMERA=camera-10fps.y4m STUDIO_PASS_OUT=out npx playwright test tests/e2e/studio-pass.spec.ts
//
// Environment (besides the harness's own: E2E_BROWSER_CHANNEL, E2E_HEADED, E2E_SYNTH_MIC, E2E_CDP_URL, LIVEKIT_E2E_BIN, E2E_KEEP_DATA):
//   STUDIO_PASS_CAMERA      the camera file, .y4m or .mjpeg (Chrome's `--use-file-for-fake-video-capture`); required unless E2E_CDP_URL attaches a Chrome that has it
//   STUDIO_PASS_TAKE_S      length of the take in seconds (default 65)
//   STUDIO_PASS_STAGE       `record` stops after the recording and its numbers; `full` (default) goes on to the editor and the exports
//   STUDIO_PASS_OUT         where the pictures and the JSON line go (default: the test's output folder)
//   STUDIO_PASS_GUEST_CDP_URL / STUDIO_PASS_GUEST_CAMERA  a browser of its own for the guest (attached, or launched with this camera file): two people on two computers; default: the guest shares the host's browser
//   STUDIO_PASS_SYNC_SOURCE a person clip (any video file): the pass then makes its own camera and microphone files from it with a sync event, a flash over the host's
//                           camera picture and a click in the host's microphone at the same instants of a 6 s loop, at STUDIO_PASS_RATE frames a second (required with it;
//                           STUDIO_PASS_CAMERA is then not used), and reads the offset of the flash against the click in both exports (`sync` in the JSON line)
//   STUDIO_PASS_SEAT_CHANGE `1`: half way through the take the host moves to another seat, so that the take has a second, late studio segment per host
//   STUDIO_PASS_RATE        a label for the frame rate of the camera file, copied into the JSON line (the spec cannot read it from the file)
//   STUDIO_PASS_EXPECT_FULL `1`: the test fails when the studio left level `full` at any sample or never switched on

const TAKE_S = Number(process.env.STUDIO_PASS_TAKE_S ?? 65);
const STAGE = process.env.STUDIO_PASS_STAGE === "record" ? "record" : "full";
const SAMPLE_S = 2;
const INSTANTS = [0.1, 0.3, 0.5, 0.7, 0.9];

test.skip(process.env.STUDIO_PASS !== "1", "a measurement and a pass with the real pipeline, run on demand (STUDIO_PASS=1)");
test.setTimeout(3_000_000);

let browser: Browser;
/** The guest's own browser (its own camera file and its own processes) when STUDIO_PASS_GUEST_CDP_URL or STUDIO_PASS_GUEST_CAMERA is set; else the guest shares `browser`. */
let guestBrowser: Browser | undefined;
let rooms: RoomHarness;

const SYNC_SOURCE = process.env.STUDIO_PASS_SYNC_SOURCE;
const SYNC_RATE = Number(process.env.STUDIO_PASS_RATE);
const syncDir = SYNC_SOURCE ? path.resolve(process.env.STUDIO_PASS_OUT ?? "studio-pass-out", "sync-media") : "";

test.beforeAll(async () => {
  let camera = process.env.STUDIO_PASS_CAMERA;
  const mics: { host: string[]; guest: string[] } = { host: [], guest: [] };
  let guestCameraFile = process.env.STUDIO_PASS_GUEST_CAMERA;
  if (SYNC_SOURCE) {
    if (!(SYNC_RATE > 0)) throw new Error("STUDIO_PASS_SYNC_SOURCE needs STUDIO_PASS_RATE (frames a second of the camera it makes)");
    mkdirSync(syncDir, { recursive: true });
    camera = makeSyncCamera(path.resolve(SYNC_SOURCE), SYNC_RATE, syncDir, true);
    guestCameraFile = makeSyncCamera(path.resolve(SYNC_SOURCE), SYNC_RATE, syncDir, false);
    mics.host = [`--use-file-for-fake-audio-capture=${makeSyncMic(syncDir, true)}`];
    mics.guest = [`--use-file-for-fake-audio-capture=${makeSyncMic(syncDir, false)}`];
  }
  if (process.env.E2E_CDP_URL) browser = await launchE2EBrowser();
  else if (camera) browser = await chromium.launch(launchOptions([...FAKE_MEDIA_ARGS, `--use-file-for-fake-video-capture=${path.resolve(camera)}`, ...mics.host]));
  else throw new Error("STUDIO_PASS_CAMERA is not set: give the camera file (.y4m or .mjpeg), or attach a Chrome that has --use-file-for-fake-video-capture with E2E_CDP_URL");
  const guestCamera = guestCameraFile;
  if (process.env.STUDIO_PASS_GUEST_CDP_URL) guestBrowser = await chromium.connectOverCDP(process.env.STUDIO_PASS_GUEST_CDP_URL);
  else if (guestCamera) guestBrowser = await chromium.launch(launchOptions([...FAKE_MEDIA_ARGS, `--use-file-for-fake-video-capture=${path.resolve(guestCamera)}`, ...mics.guest]));
});

test.afterAll(async () => {
  await guestBrowser?.close();
  await browser?.close();
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

const stat = async (page: Page, name: string): Promise<number> => Number((await page.getByTestId("studio-state").getAttribute(`data-${name}`)) ?? "NaN");
const mean = (values: number[]): number => (values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : NaN);
const ffmpeg = (...args: string[]): void => void execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);

/** Average and darkest/brightest luma (0 to 255) of one picture: a black frame is near 16, a live picture is not. */
function luma(file: string): number {
  const out = execFileSync("ffmpeg", ["-hide_banner", "-i", file, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-f", "null", "-"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
  return Number(/YAVG=([\d.]+)/.exec(out)?.[1] ?? NaN);
}

test("a real studio take goes from the call through the editor to the exported episode", async () => {
  const outDir = path.resolve(process.env.STUDIO_PASS_OUT ?? test.info().outputPath("studio-pass"));
  mkdirSync(path.join(outDir, "frames"), { recursive: true });
  const result: Record<string, unknown> = { camera: process.env.STUDIO_PASS_CAMERA ?? "attached over E2E_CDP_URL", cameraRate: process.env.STUDIO_PASS_RATE ?? null, takeSecRequested: TAKE_S, loadAvgAtStart: loadavg().map((value) => round(value, 2)) };
  result.graphics = await logGraphicsRenderer(browser);
  result.guestOwnBrowser = guestBrowser !== undefined;

  // ---- the call: two people, a studio, a seat each ----
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const guest = (await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", guestBrowser ? { browser: guestBrowser } : {})).page;
  const pages = [host, guest];
  for (const page of pages) await prepareRecorder(page);
  for (const page of pages) await joinCall(page);
  await expectCallTiles(pages, 2);

  await host.getByTestId("call-studio").click();
  await host.getByTestId("studio-loft").click();
  await expect(host.getByTestId("studio-loft")).toHaveAttribute("aria-checked", "true");
  await host.getByTestId("studio-seat-3").click();
  await expect(host.getByTestId("studio-seat-3")).toHaveAttribute("aria-checked", "true");
  await guest.getByTestId("call-studio").click();
  await expect(guest.getByTestId("studio-seat-3")).toBeDisabled();
  await guest.getByTestId("studio-seat-5").click();
  await expect(guest.getByTestId("studio-seat-5")).toHaveAttribute("aria-checked", "true");
  let studioOnBeforeTake = true;
  for (const page of pages) {
    await expect(page.getByTestId("studio-state"))
      .toContainText(/studio is on/i, { timeout: 120_000 })
      .catch(() => {
        studioOnBeforeTake = false;
      });
  }
  result.studioOnBeforeTake = studioOnBeforeTake;
  result.levelBeforeTake = await Promise.all(pages.map((page) => page.getByTestId("studio-state").getAttribute("data-level")));
  for (const page of pages) await page.keyboard.press("Escape");

  // ---- the take, sampled every SAMPLE_S seconds ----
  const cdps: CDPSession[] = await Promise.all(pages.map((page) => page.context().newCDPSession(page)));
  for (const cdp of cdps) await cdp.send("Performance.enable");
  const taskSec = async (cdp: CDPSession): Promise<number> => ((await cdp.send("Performance.getMetrics")).metrics.find((metric) => metric.name === "TaskDuration")?.value ?? 0);
  const mainBefore = await Promise.all(cdps.map(taskSec));
  const started = await startTake(host);
  const mainStart = Date.now();
  const timeline: { t: number; level: string[]; busy: number[]; segMs: number[]; drawMs: number[]; framesIn: number[]; framesOut: number[]; gapDropped: number[]; wallMs: number[] }[] = [];
  let seatChanged = process.env.STUDIO_PASS_SEAT_CHANGE !== "1";
  while ((Date.now() - started) / 1000 < TAKE_S) {
    await host.waitForTimeout(SAMPLE_S * 1000);
    if (!seatChanged && (Date.now() - started) / 1000 > TAKE_S / 2) {
      await host.getByTestId("call-studio").click({ timeout: 15_000 });
      await host.getByTestId("studio-seat-1").click({ timeout: 15_000 });
      await expect(host.getByTestId("studio-seat-1")).toHaveAttribute("aria-checked", "true");
      await host.keyboard.press("Escape");
      seatChanged = true;
    }
    timeline.push({
      t: Math.round((Date.now() - started) / 100) / 10,
      level: await Promise.all(pages.map(async (page) => (await page.getByTestId("studio-state").getAttribute("data-level")) ?? "")),
      busy: await Promise.all(pages.map((page) => stat(page, "busy"))),
      segMs: await Promise.all(pages.map((page) => stat(page, "seg-ms"))),
      drawMs: await Promise.all(pages.map((page) => stat(page, "draw-ms"))),
      framesIn: await Promise.all(pages.map((page) => stat(page, "frames-in"))),
      framesOut: await Promise.all(pages.map((page) => stat(page, "frames-out"))),
      gapDropped: await Promise.all(pages.map((page) => stat(page, "gap-dropped"))),
      wallMs: await Promise.all(pages.map((page) => stat(page, "wall-ms"))),
    });
  }
  const mainAfter = await Promise.all(cdps.map(taskSec));
  const takeSec = (Date.now() - started) / 1000;
  await stopTake(host);
  await endSession(host, [guest]);

  const column = (pick: (row: (typeof timeline)[number]) => number[], person: number): number[] => timeline.map((row) => pick(row)[person] ?? NaN).filter(Number.isFinite);
  result.takeSec = round(takeSec);
  result.sampleEverySec = SAMPLE_S;
  result.levelTimeline = timeline.map((row) => `t+${Math.round(row.t)}s ${row.level.map((level, person) => `p${person}:${level}`).join(" ")}`);
  result.samples = timeline;
  result.levelsSeen = [...new Set(timeline.flatMap((row) => row.level))];
  result.stayedFull = timeline.length > 0 && timeline.every((row) => row.level.every((level) => level === "full"));
  result.perPerson = pages.map((_, person) => ({
    workerBusyAvg: round(mean(column((row) => row.busy, person)), 3),
    workerBusyMax: round(Math.max(...column((row) => row.busy, person)), 3),
    segMsAvg: round(mean(column((row) => row.segMs, person))),
    drawMsAvg: round(mean(column((row) => row.drawMs, person))),
    /** Frames the worker took in per second of its own windows (the rate the camera delivered into the studio), and the share of frames it let go. */
    framesInPerSec: round(mean(timeline.map((row) => ((row.framesIn[person] ?? 0) / (row.wallMs[person] ?? 1)) * 1000).filter(Number.isFinite)), 2),
    framesOutPerSec: round(mean(timeline.map((row) => ((row.framesOut[person] ?? 0) / (row.wallMs[person] ?? 1)) * 1000).filter(Number.isFinite)), 2),
    gapDroppedTotal: timeline.reduce((sum, row) => sum + (row.gapDropped[person] ?? 0), 0),
    mainThreadBusyPct: round(((mainAfter[person]! - mainBefore[person]!) / ((Date.now() - mainStart) / 1000)) * 100),
  }));

  // ---- what the collector wrote: the studio file of each person against their raw camera file ----
  const manifest = await readManifest(sessionId);
  type FileFacts = Intervals & { file: string; startAfterCameraMs?: number; seat?: number; studio?: string };
  const files: Record<string, { raw: FileFacts; studio: FileFacts[] }> = {};
  for (const name of ["Hanna", "Bartek"]) {
    const person = participantByName(manifest, name);
    const camera = person.tracks.find((track) => track.kind === "camera")!;
    const rawFile = trackFile(sessionId, person, camera);
    const studioTracks = person.tracks.filter((track) => track.kind === "studio");
    files[name] = {
      raw: { ...intervals(rawFile), file: path.basename(rawFile) },
      studio: studioTracks.map((track) => ({
        ...intervals(trackFile(sessionId, person, track)),
        file: track.file ?? "",
        startAfterCameraMs: Math.round(track.startServerMsEstimated - camera.startServerMsEstimated),
        ...(track.studio ? { seat: track.studio.seat, studio: track.studio.id } : {}),
      })),
    };
  }
  result.files = files;
  if (SYNC_SOURCE) {
    // Ground truth of the placement, from the files themselves: a studio file and the camera file of one person hold the same camera frames, so the same flash
    // is in both. Where the flash is in each file says how far apart in time the two files really begin; the manifest says how far apart they are placed.
    // `errorMs` = placed minus real, positive: the studio picture is laid later than its camera (`byStartTimesMs`: where the start times of the two recordings would put it). Needs the host's flash (the guest's camera has none).
    const person = participantByName(manifest, "Hanna");
    const camera = person.tracks.find((track) => track.kind === "camera")!;
    const cameraFlash = fileFlashes(trackFile(sessionId, person, camera));
    const placement = person.tracks
      .filter((track) => track.kind === "studio")
      .map((track) => {
        const flash = fileFlashes(trackFile(sessionId, person, track));
        // the flash comes every LOOP_SEC, so the files differ by the measured amount plus a whole number of loops: the one nearest to where the manifest placed it
        // the period of the flash as the camera file shows it (the camera's clock and the clip's loop do not agree to the millisecond, and a few loops add up)
        const period = cameraFlash.length > 1 ? ((cameraFlash[cameraFlash.length - 1] ?? 0) - (cameraFlash[0] ?? 0)) / (cameraFlash.length - 1) : LOOP_SEC;
        // where the project puts the studio file in the camera file: by the figure the client declared, else by the start times (a take under 300 s has no drift correction, rate 1)
        const placedMs = track.studio?.cameraOffsetMs ?? track.startServerMsEstimated - camera.startServerMsEstimated;
        const rawMs = ((cameraFlash[0] ?? NaN) - (flash[0] ?? NaN)) * 1000;
        const realMs = rawMs + period * 1000 * Math.round((placedMs - rawMs) / (period * 1000));
        return {
          seat: track.studio?.seat ?? null,
          declared: track.studio?.cameraOffsetMs !== undefined,
          byStartTimesMs: round(track.startServerMsEstimated - camera.startServerMsEstimated),
          placedMs: round(placedMs),
          realMs: round(realMs),
          errorMs: round(placedMs - realMs),
        };
      });
    result.studioPlacement = placement;
  }
  result.uncaughtErrors = rooms.uncaughtErrors;
  const finish = (): void => {
    console.log("STUDIO_PASS " + JSON.stringify(result));
    appendFileSync(path.join(outDir, "studio-pass.jsonl"), JSON.stringify(result) + "\n");
  };
  if (process.env.STUDIO_PASS_EXPECT_FULL === "1") expect(result.stayedFull && studioOnBeforeTake, "the studio stayed at level full for the whole take").toBe(true);
  const haveStudio = Object.values(files).every((entry) => entry.studio.length > 0);
  if (STAGE === "record" || !haveStudio) {
    result.editorStage = STAGE === "record" ? "not asked for" : "skipped: a person has no studio recording";
    finish();
    expect(Object.values(files).every((entry) => entry.raw.frames > 0)).toBe(true);
    return;
  }

  // ---- the project and the editor ----
  const editor = await host.context().newPage();
  editor.on("dialog", (dialog) => void dialog.accept());
  await editor.setViewportSize({ width: 1440, height: 1100 });
  await editor.goto(`/project/${sessionId}?hooks=1`);
  await editor.getByTestId("pj-create").click();
  await prepareRecordings(editor);
  await openStep(editor, "episode");
  await openFold(editor, "pj-lay-section");
  await expect(editor.getByTestId("pj-layout")).toBeVisible();
  const sceneRows = editor.locator('[data-testid="pj-lay-scene"]');
  await expect.poll(() => sceneRows.count()).toBeGreaterThanOrEqual(1);
  const canvas = editor.getByTestId("pj-lay-canvas");
  const shown = editor.locator('[data-testid="pj-lay-look"]:not([hidden])');
  await expect(editor.getByTestId("pj-lay-look-studio")).toHaveAttribute("aria-pressed", "true");
  const sceneLooks = await sceneRows.evaluateAll((rows) => rows.map((row) => ({ start: Number(row.getAttribute("data-start")), end: Number(row.getAttribute("data-end")), look: row.getAttribute("data-look") })));
  const notes = await editor.getByTestId("pj-lay-look-note").allTextContents();
  const seek = (ms: number): Promise<void> =>
    editor.evaluate(async (at) => {
      const hook: { seekMs(ms: number): Promise<void> } = Reflect.get(window, "__syncPreview");
      await hook.seekMs(at);
    }, ms);
  const episodeMs = Math.round(Math.min(...Object.values(files).map((entry) => entry.raw.durationSec)) * 1000);
  const previewAt: { ms: number; via: string[]; look: string | null }[] = [];
  for (const share of INSTANTS) {
    const ms = Math.round(episodeMs * share);
    await seek(ms);
    previewAt.push({ ms, via: await shown.evaluateAll((boxes) => boxes.map((box) => box.getAttribute("data-via") ?? "")), look: await canvas.getAttribute("data-look") });
  }
  result.editor = { scenes: sceneLooks.length, sceneLooks, studioMissingNotes: notes, previewAt, episodeMsApprox: episodeMs };
  const studioInstants = previewAt.filter((entry) => entry.via.includes("studio")).length;
  expect(studioInstants, `the preview showed the studio picture at ${studioInstants} of ${INSTANTS.length} instants`).toBeGreaterThanOrEqual(2);
  await seek(Math.round(episodeMs * 0.5));
  await editor.getByTestId("pj-layout").scrollIntoViewIfNeeded();
  await editor.screenshot({ path: path.join(outDir, "editor-studio.png"), fullPage: false });

  // one fragment to plain tiles and back
  const saved = (): Promise<void> => expect(editor.getByTestId("pj-lay-save")).toHaveAttribute("data-status", "saved");
  const mid = Math.floor(sceneLooks.length / 2);
  const midStart = Number(await sceneRows.nth(mid).getAttribute("data-start"));
  await editor.getByTestId("pj-lay-scene-look").nth(mid).selectOption("plain");
  await expect(sceneRows.nth(mid)).toHaveAttribute("data-look", "plain");
  await seek(midStart + 1000);
  await expect(canvas).toHaveAttribute("data-look", "plain");
  await expect(shown).toHaveCount(0);
  await saved();
  await editor.getByTestId("pj-lay-undo").click();
  await expect(sceneRows.nth(mid)).toHaveAttribute("data-look", "studio");
  await saved();
  await seek(midStart + 1000);
  const backViaStudio = await shown.evaluateAll((boxes) => boxes.map((box) => box.getAttribute("data-via")));
  result.fragmentSwitch = { scene: mid, startMs: midStart, plainShowedNoStudioPicture: true, afterUndoVia: backViaStudio };

  // ---- the two exports of the whole episode ----
  const exportRow = (index: number) => editor.getByTestId("pj-ex-row").nth(index);
  const download = async (index: number, name: string): Promise<string> => {
    const href = (await exportRow(index).getByTestId("pj-ex-download").getAttribute("href")) ?? "";
    const response = await editor.context().request.get(href);
    expect(response.status()).toBe(200);
    const file = path.join(outDir, name);
    writeFileSync(file, await response.body());
    return file;
  };
  // the fake microphone never changes speaker, so the scenes are one solo scene of the host; a grid shows both people in both exports
  await editor.getByTestId("pj-lay-layout-grid").click();
  await expect(editor.getByTestId("pj-lay-layout-grid")).toHaveAttribute("aria-pressed", "true");
  await saved();
  await editor.getByTestId("pj-lay-look-plain").click();
  await expect(editor.getByTestId("pj-lay-look-plain")).toHaveAttribute("aria-pressed", "true");
  await saved();
  await openFold(editor, "pj-ex-section");
  await editor.getByTestId("pj-ex-preset").selectOption("youtube-1080p30");
  const plainStarted = Date.now();
  await editor.getByTestId("pj-ex-render").click();
  await expect(editor.getByTestId("pj-ex-row")).toHaveCount(1, { timeout: 1_200_000 });
  const plainRenderSec = (Date.now() - plainStarted) / 1000;
  const plainFile = await download(0, "export-plain.mp4");
  await editor.getByTestId("pj-lay-look-studio").click();
  await expect(editor.getByTestId("pj-lay-look-studio")).toHaveAttribute("aria-pressed", "true");
  await saved();
  const studioStarted = Date.now();
  await editor.getByTestId("pj-ex-render").click();
  await expect(editor.getByTestId("pj-ex-row")).toHaveCount(2, { timeout: 1_200_000 });
  const studioRenderSec = (Date.now() - studioStarted) / 1000;
  const studioFile = await download(0, "export-studio.mp4");

  const plainSec = durationSec(plainFile);
  const studioSec = durationSec(studioFile);
  // five instants spread over the episode: the same instants in both exports, 1280 x 720 pictures
  const pictures: { atSec: number; studioLuma: number; plainLuma: number; studioFile: string; plainFile: string }[] = [];
  for (const [index, share] of INSTANTS.entries()) {
    const atSec = round(studioSec * share, 2);
    const studioPng = path.join(outDir, "frames", `studio-${index + 1}.png`);
    const plainPng = path.join(outDir, "frames", `plain-${index + 1}.png`);
    ffmpeg("-ss", String(atSec), "-i", studioFile, "-frames:v", "1", "-vf", "scale=1280:-2", studioPng);
    ffmpeg("-ss", String(atSec), "-i", plainFile, "-frames:v", "1", "-vf", "scale=1280:-2", plainPng);
    pictures.push({ atSec, studioLuma: round(luma(studioPng)), plainLuma: round(luma(plainPng)), studioFile: `frames/studio-${index + 1}.png`, plainFile: `frames/plain-${index + 1}.png` });
  }
  // a short clip of the studio export that a person can play (20 s from the middle, under 25 MiB)
  if (SYNC_SOURCE) {
    // the offset of the flash against the click, in each export: the sync event is the same instants of the same loop in both, so the pipeline is what differs
    const plain = measureSync(plainFile);
    const studio = measureSync(studioFile);
    const diffs = studio.pairs.flatMap((pair) => {
      const other = plain.pairs.reduce<(typeof plain.pairs)[number] | null>((best, candidate) => (best === null || Math.abs(candidate.clickSec - pair.clickSec) < Math.abs(best.clickSec - pair.clickSec) ? candidate : best), null);
      return other !== null && Math.abs(other.clickSec - pair.clickSec) < 0.2 ? [{ atSec: round(pair.clickSec, 3), plainMs: round(other.offsetMs), studioMs: round(pair.offsetMs), studioMinusPlainMs: round(pair.offsetMs - other.offsetMs) }] : [];
    });
    const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;
    result.sync = {
      cameraRate: SYNC_RATE,
      plain: plain.pairs.map((pair) => ({ atSec: round(pair.clickSec, 3), offsetMs: round(pair.offsetMs) })),
      studio: studio.pairs.map((pair) => ({ atSec: round(pair.clickSec, 3), offsetMs: round(pair.offsetMs) })),
      events: diffs,
      plainMedianMs: round(median(plain.pairs.map((pair) => pair.offsetMs))),
      studioMedianMs: round(median(studio.pairs.map((pair) => pair.offsetMs))),
      studioMinusPlainMedianMs: round(median(diffs.map((diff) => diff.studioMinusPlainMs))),
      studioMinusPlainMaxAbsMs: round(Math.max(...diffs.map((diff) => Math.abs(diff.studioMinusPlainMs)))),
    };
  }
  const clip = path.join(outDir, "studio-export-clip.mp4");
  ffmpeg("-ss", String(Math.max(0, studioSec / 2 - 10)), "-t", "20", "-i", studioFile, "-vf", "scale=1280:-2", "-c:v", "libx264", "-crf", "26", "-preset", "veryfast", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", clip);
  result.exports = {
    preset: "youtube-1080p30",
    studio: { sec: round(studioSec, 3), frames: frameTimes(studioFile).length, renderSec: round(studioRenderSec), bytes: statSync(studioFile).size },
    plain: { sec: round(plainSec, 3), frames: frameTimes(plainFile).length, renderSec: round(plainRenderSec), bytes: statSync(plainFile).size },
    lengthDifferenceSec: round(Math.abs(studioSec - plainSec), 3),
    pictures,
    clipBytes: statSync(clip).size,
  };
  finish();
  expect(Math.abs(studioSec - plainSec), "the two exports are as long as each other").toBeLessThan(0.2);
  expect(statSync(clip).size).toBeLessThan(25 * 1024 * 1024);
  expect(readFileSync(studioFile).equals(readFileSync(plainFile)), "the studio export differs from the plain one").toBe(false);
});

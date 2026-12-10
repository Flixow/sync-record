import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, expect, test } from "@playwright/test";
import { TRICKLE_REQUEST_BYTES } from "../../src/web/lib/uploader.js";
import { TRICKLE_MAX } from "../../src/web/lib/upload-policy.js";
import {
  RoomHarness,
  endSession,
  expectBackInConversation,
  expectCallTiles,
  expectNoNotice,
  expectNotice,
  expectRecordedTracks,
  expectRecording,
  expectUploadsComplete,
  joinCall,
  launchBusyCameraBrowser,
  launchE2EBrowser,
  liveManifest,
  participantByName,
  prepareRecorder,
  removeE2EData,
  startTake,
  stopTake,
} from "../support/room-e2e.js";

// While a take runs and the call is connected, the call has the bandwidth: recordings upload within one shared budget in small, evenly
// spaced requests (ADR 0001, D10, upload-policy.ts) and catch up when the take stops. The cameras here are noise, because Chrome's test
// pattern encodes below the trickle rate.

let browser: Browser;
let busyBrowser: Browser;
let rooms: RoomHarness;
let mediaDir: string;

test.setTimeout(420_000);

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
  mediaDir = await mkdtemp(path.join(tmpdir(), "e2e-busy-"));
  busyBrowser = await launchBusyCameraBrowser(mediaDir);
});

test.afterAll(async () => {
  await browser?.close();
  await busyBrowser?.close();
  await rm(mediaDir, { recursive: true, force: true });
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

const MEASURE_AFTER_SEC = 40;

test("during a take with the call connected the upload trickles within the budget in small requests; after the stop everything uploads", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { browser: busyBrowser });
  const { page: celina } = await rooms.joinAsGuest(hostSeat.invite, "Celina", "en", { browser: busyBrowser });
  for (const page of [host, bartek, celina]) await prepareRecorder(page);
  // Bartek is in the call; Celina records the same noise but stays out of it, so her upload is not held back (the control). A guest
  // joins the call by itself, so she leaves it again.
  await joinCall(host);
  await joinCall(bartek);
  await joinCall(celina);
  await celina.getByTestId("call-leave").click();
  await expect(celina.getByTestId("call-join")).toBeVisible();
  await expectCallTiles([host, bartek], 2);

  await startTake(host);
  await expectRecording([host, bartek, celina]);

  const uploadLine = (page: typeof bartek) => page.getByTestId("upload-mode");
  await expectNotice(bartek, "upload-mode");
  await expect(uploadLine(bartek)).toHaveAttribute("data-mode", "trickle");
  await expectNoNotice(celina, "upload-mode", "outside the call there is nothing to protect");

  // ---- the size of every data request of the trickling participant, and what the collector has received against the age of the recording ----
  const requestSizes: number[] = [];
  bartek.on("request", (request) => {
    if (request.method() === "PUT" && /\/tracks\/[^/]+\/data\?offset=/.test(request.url())) requestSizes.push(request.postDataBuffer()?.length ?? 0);
  });
  const received = async (name: string): Promise<{ bytes: number; ageSec: number }> => {
    const manifest = await liveManifest(host, sessionId);
    const camera = participantByName(manifest, name).tracks.find((track) => track.kind === "camera");
    if (!camera) throw new Error(`no camera track of ${name} in the live manifest`);
    return { bytes: camera.bytesReceived, ageSec: (Date.now() - camera.startServerMsEstimated) / 1000 };
  };
  const samples: string[] = [];
  let last = { trickling: { bytes: 0, ageSec: 0 }, control: { bytes: 0, ageSec: 0 } };
  while (last.trickling.ageSec < MEASURE_AFTER_SEC) {
    await bartek.waitForTimeout(5000);
    last = { trickling: await received("Bartek"), control: await received("Celina") };
    samples.push(`${last.trickling.ageSec.toFixed(0)} s: in call ${(last.trickling.bytes / 1024).toFixed(0)} KiB, outside ${(last.control.bytes / 1024).toFixed(0)} KiB`);
    // The budget is shared by all of Bartek's tracks and never above TRICKLE_MAX; one request may go ahead of it. One second of
    // slack: the start of the track is an estimate on the server's clock.
    expect(last.trickling.bytes, `the trickling upload stays within ${TRICKLE_MAX} B/s + one request (${samples.join("; ")})`).toBeLessThanOrEqual(TRICKLE_MAX * (last.trickling.ageSec + 1) + TRICKLE_REQUEST_BYTES);
  }
  // The control (outside the call) uploads at the speed of its recording; it is kept in the samples to compare by eye. Whether the
  // trickle falls behind it depends on how fast the noise encodes against the budget, so only the bound and the request sizes are asserted.
  expect(requestSizes.length, "the trickle keeps sending while the take runs").toBeGreaterThan(MEASURE_AFTER_SEC / 4);
  expect(Math.max(...requestSizes), `every request during the take is at most ${TRICKLE_REQUEST_BYTES} bytes`).toBeLessThanOrEqual(TRICKLE_REQUEST_BYTES);
  await expect(uploadLine(bartek)).toHaveAttribute("data-mode", "trickle");
  test.info().annotations.push({ type: "upload samples", description: samples.join("; ") });

  // ---- the take stops: back to full speed, and what was held back arrives ----
  await stopTake(host);
  await expectBackInConversation([host, bartek], 2);
  await expect(celina.getByTestId("rec-badge")).toBeHidden({ timeout: 30_000 });
  await expect(uploadLine(bartek)).toHaveJSProperty("hidden", true, { timeout: 30_000 });
  await expectUploadsComplete(bartek);
  await expectUploadsComplete(celina);
  await endSession(host, [bartek, celina]);
  await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera"], Celina: ["audio", "camera"] },
    minDurationSec: MEASURE_AFTER_SEC,
  });
  expect(rooms.uncaughtErrors).toEqual([]);
});

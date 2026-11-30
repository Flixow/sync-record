import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, expect, test } from "@playwright/test";
import { BATCH_BYTES } from "../../src/web/lib/uploader.js";
import { TRICKLE_BYTES_PER_SECOND } from "../../src/web/lib/upload-policy.js";
import {
  RoomHarness,
  endSession,
  expectBackInConversation,
  expectCallTiles,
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

// While a take runs and the call is connected, the call has the bandwidth: recordings upload slowly (ADR 0001, D11, upload-policy.ts)
// and catch up when the take stops. The cameras here are noise, because Chrome's test pattern encodes below the trickle rate.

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

test("during a take with the call connected the upload trickles below the recording; after the stop everything uploads", async () => {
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
  await expect(uploadLine(bartek)).toBeVisible();
  await expect(uploadLine(bartek)).toHaveAttribute("data-mode", "trickle");
  await expect(uploadLine(celina), "outside the call there is nothing to protect").toBeHidden();

  // ---- sample what the collector has received, against the age of the recording ----
  const received = async (name: string): Promise<{ bytes: number; ageSec: number }> => {
    const manifest = await liveManifest(host, sessionId);
    const camera = participantByName(manifest, name).tracks.find((track) => track.kind === "camera");
    if (!camera) throw new Error(`no camera track of ${name} in the live manifest`);
    return { bytes: camera.bytesReceived, ageSec: (Date.now() - camera.startServerMsEstimated) / 1000 };
  };
  const bound = (ageSec: number): number => TRICKLE_BYTES_PER_SECOND * ageSec + BATCH_BYTES;
  const samples: string[] = [];
  let last = { trickling: { bytes: 0, ageSec: 0 }, control: { bytes: 0, ageSec: 0 } };
  let waits = 0; // sample intervals in which the trickling upload sent nothing while the control's went on
  while (last.trickling.ageSec < MEASURE_AFTER_SEC) {
    await bartek.waitForTimeout(5000);
    const before = last;
    last = { trickling: await received("Bartek"), control: await received("Celina") };
    if (before.trickling.bytes > 0 && last.trickling.bytes === before.trickling.bytes && last.control.bytes - before.control.bytes > 200 * 1024) waits += 1;
    samples.push(`${last.trickling.ageSec.toFixed(0)} s: in call ${(last.trickling.bytes / 1024).toFixed(0)} KiB, outside ${(last.control.bytes / 1024).toFixed(0)} KiB`);
    // one second of slack: the start of the track is an estimate on the server's clock
    expect(last.trickling.bytes, `the trickling upload stays within ${TRICKLE_BYTES_PER_SECOND} B/s + one batch (${samples.join("; ")})`).toBeLessThanOrEqual(bound(last.trickling.ageSec + 1));
  }
  // The control records faster than a trickle and uploads at the speed of the recording. The trickle sends in batches with pauses between
  // them, so its total is lumpy (a ratio of the two totals depends on where the last batch fell): what shows the limit is that it paused
  // while the control went on, and that it is behind the control at the end.
  expect(last.control.bytes, `the control's recording is faster than a trickle and its upload is not limited (${samples.join("; ")})`).toBeGreaterThan(TRICKLE_BYTES_PER_SECOND * last.control.ageSec * 1.3);
  expect(waits, `the trickling upload paused between batches while the control's went on (${samples.join("; ")})`).toBeGreaterThanOrEqual(1);
  expect(last.trickling.bytes, `the call participant's upload is behind the control's (${samples.join("; ")})`).toBeLessThan(last.control.bytes);
  await expect(uploadLine(bartek)).toHaveAttribute("data-mode", "trickle");
  test.info().annotations.push({ type: "upload samples", description: samples.join("; ") });

  // ---- the take stops: back to full speed, and what was held back arrives ----
  await stopTake(host);
  await expectBackInConversation([host, bartek], 2);
  await expect(celina.getByTestId("rec-badge")).toBeHidden({ timeout: 30_000 });
  await expect(uploadLine(bartek)).toBeHidden({ timeout: 30_000 });
  await expectUploadsComplete(bartek);
  await expectUploadsComplete(celina);
  await endSession(host, [bartek, celina]);
  await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera"], Celina: ["audio", "camera"] },
    minDurationSec: MEASURE_AFTER_SEC,
  });
  expect(rooms.uncaughtErrors).toEqual([]);
});

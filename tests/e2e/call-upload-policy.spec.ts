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
  // Bartek is in the call; Celina records the same noise but stays out of it, so her upload is not held back (the control)
  await joinCall(host);
  await joinCall(bartek);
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
  while (last.trickling.ageSec < MEASURE_AFTER_SEC) {
    await bartek.waitForTimeout(5000);
    last = { trickling: await received("Bartek"), control: await received("Celina") };
    samples.push(`${last.trickling.ageSec.toFixed(0)} s: in call ${(last.trickling.bytes / 1024).toFixed(0)} KiB, outside ${(last.control.bytes / 1024).toFixed(0)} KiB`);
    // one second of slack: the start of the track is an estimate on the server's clock
    expect(last.trickling.bytes, `the trickling upload stays within ${TRICKLE_BYTES_PER_SECOND} B/s + one batch (${samples.join("; ")})`).toBeLessThanOrEqual(bound(last.trickling.ageSec + 1));
  }
  // the control uploads at the speed of the recording, which is well above the trickle rate (so the limit has something to hold back), and the trickle is behind it
  expect(last.control.bytes, `the control's recording is faster than a trickle and its upload is not limited (${samples.join("; ")})`).toBeGreaterThan(TRICKLE_BYTES_PER_SECOND * last.control.ageSec * 1.3);
  expect(last.trickling.bytes, `the call participant's upload is held back (${samples.join("; ")})`).toBeLessThan(last.control.bytes * 0.75);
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

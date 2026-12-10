import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import {
  RoomHarness,
  durationSec,
  endSession,
  expectRecordedTracks,
  expectUploadsComplete,
  launchE2EBrowser,
  openNotices,
  openPanel,
  openSetup,
  participantByName,
  prepareRecorder,
  removeE2EData,
  startTakeTimed,
  trackFile,
} from "../support/room-e2e.js";

// S-1139: the storage warning is about the share of storage the browser gives this app (`navigator.storage.estimate()`), never the disk,
// and it counts minutes at the rate the recorders really write. A storage that refuses writes (QuotaExceededError) loses no chunk: they wait
// in memory, upload from there and are written once there is room; what the collector confirmed leaves the browser storage.
//
// The page's estimate is stubbed (`state.quota`/`state.usage`) and the writes of the origin private file system are made to fail
// (`state.refuse`) by a script that runs before the app.

const MB = 1024 * 1024;

/** Where a screenshot goes: `E2E_SHOTS_DIR` when set (to keep them for a report), else the output of the test. */
const shotPath = (name: string): string => (process.env.E2E_SHOTS_DIR ? path.join(process.env.E2E_SHOTS_DIR, name) : test.info().outputPath(name));

/**
 * Runs in the page before the app: a stubbed `navigator.storage.estimate()` (from the start: 10 GiB, 50 MB used) and writes that fail
 * like a full storage. `real()` is the browser's own estimate.
 */
function lowQuota(): void {
  const estimate = StorageManager.prototype.estimate;
  const state = { quota: (10 * 1024 * 1024 * 1024) as number | null, usage: 50 * 1024 * 1024, refuse: false, refused: 0, real: () => estimate.call(navigator.storage) };
  (window as unknown as { storageTest: typeof state }).storageTest = state;
  StorageManager.prototype.estimate = async function (this: StorageManager) {
    return state.quota === null ? estimate.call(this) : { quota: state.quota, usage: state.usage };
  };
  const write = FileSystemWritableFileStream.prototype.write;
  FileSystemWritableFileStream.prototype.write = function (this: FileSystemWritableFileStream, data: FileSystemWriteChunkType) {
    if (!state.refuse) return write.call(this, data);
    state.refused += 1;
    return Promise.reject(new DOMException("The quota has been exceeded.", "QuotaExceededError"));
  };
}

const setStorage = (page: Page, change: { quota?: number | null; usage?: number; refuse?: boolean }): Promise<void> =>
  page.evaluate((value) => void Object.assign((window as unknown as { storageTest: object }).storageTest, value), change);

/** Chunk files (`c…`) left in this origin's private file system, over every recording of every session. */
const chunkFilesOnDevice = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    let count = 0;
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("syncrecord", { create: true });
    for await (const session of root.values()) {
      if (session.kind !== "directory") continue;
      for await (const recording of session.values()) {
        if (recording.kind !== "directory") continue;
        for await (const entry of recording.values()) if (/^c\d{6}/.test(entry.name)) count += 1;
      }
    }
    return count;
  });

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

test("low browser storage: the warning names the browser's limit and counts real minutes, a refused write loses nothing, uploaded data leaves the device", async () => {
  test.setTimeout(300_000);
  const hostSeat = await rooms.createSession("Hanna", "en", { init: [lowQuota] });
  const { page: host, sessionId } = hostSeat;

  await test.step("setup: the storage section speaks of the browser's storage for SyncRecord, not of the disk", async () => {
    const real = await host.evaluate(() => (window as unknown as { storageTest: { real(): Promise<StorageEstimate> } }).storageTest.real());
    console.log(`S1139 this Chrome's own estimate: quota ${real.quota} B, usage ${real.usage} B, quota minus usage ${(real.quota ?? 0) - (real.usage ?? 0)} B`);
    await prepareRecorder(host);
    const setup = await openSetup(host);
    await expect(setup).toContainText("Browser storage");
    await expect(setup.getByTestId("storage-line")).toContainText(/This browser reports room for 10(\.0)? GB more for SyncRecord on this computer \(it holds 50(\.0)? MB now\)/);
    await expect(setup.getByTestId("storage-ok")).toBeVisible();
    await expect(setup).not.toContainText(/disk space/i);
    await host.keyboard.press("Escape");
  });

  const recordingSince = Date.now();
  await startTakeTimed(host, [host], "storage quota");

  await test.step("comfortable headroom: no warning while recording", async () => {
    await host.waitForTimeout(25_000); // the recorders' own rate counts after 20 s
    await openPanel(host, "recording");
    await expect(host.getByTestId("rec-badge")).toBeVisible();
    await expect(host.getByTestId("storage-live")).toHaveCount(0);
  });

  await test.step("the reported incident: 95.3 MB left. The warning names the browser's limit and counts minutes at the measured rate", async () => {
    await setStorage(host, { quota: 95.3 * MB, usage: 0 });
    // Running low is a notice of the status island's lane, opened to read it; the critical level floats above the dock by itself
    // (S-1127). The live check runs every 15 s.
    const banner = host.getByTestId("storage-live");
    await expect(async () => {
      if (!(await banner.isVisible())) await openNotices(host, 1000);
      await expect(banner).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 30_000 });
    const text = (await banner.textContent()) ?? "";
    expect(text).toContain("not your disk");
    expect(text).toContain("95.3 MB left");
    expect(text).not.toMatch(/disk space/i);
    const minutes = Number(/about (\d+) min/.exec(text)?.[1]);
    const written = await host.evaluate(() => [...document.querySelectorAll('[data-testid^="track-"]')].map((row) => row.textContent ?? ""));
    // The old check counted 5 minutes here (the requested 2.5 Mbit/s of the camera plus the microphone); the fake camera writes far less.
    console.log(`S1139 live warning at 95.3 MB: "${text}" (minutes ${minutes}; requested-bitrate estimate was 5); tracks: ${written.join(" | ")}`);
    expect(minutes).toBeGreaterThan(5);
    await host.screenshot({ path: shotPath("live-warning.png") });
  });

  await test.step("headroom back to comfortable: the warning goes away", async () => {
    await setStorage(host, { quota: 10 * 1024 * MB, usage: 0 });
    await expect(host.getByTestId("storage-live")).toHaveCount(0, { timeout: 30_000 });
  });

  const held = host.getByTestId("storage-held");
  await test.step("the storage refuses every write (QuotaExceededError): recording goes on, the chunks upload from memory, the notice says so", async () => {
    await setStorage(host, { refuse: true });
    await expect(held).toBeVisible({ timeout: 10_000 });
    await expect(held).toContainText("not your disk");
    await expect(held).toContainText("Keep this tab open");
    await host.waitForTimeout(8000);
    await expect(host.getByTestId("rec-badge")).toBeVisible();
  });

  await test.step("... and the network drops too: the chunks wait in memory, the notice says how much", async () => {
    await host.context().setOffline(true);
    await expect(held).toContainText(/Waiting in memory now: \d/, { timeout: 15_000 });
    await host.waitForTimeout(10_000);
    const state = await host.evaluate(() => (window as unknown as { storageTest: { refused: number } }).storageTest.refused);
    console.log(`S1139 refused writes so far: ${state}; notice while offline: "${await held.textContent()}"`);
    expect(state).toBeGreaterThan(10);
    await host.screenshot({ path: shotPath("held-notice.png") });
    await expect(host.getByTestId("rec-badge")).toBeVisible();
  });

  await test.step("network and storage back: the held chunks upload or are written, the notice goes", async () => {
    await host.context().setOffline(false);
    await setStorage(host, { refuse: false });
    await expect(held).toHaveCount(0, { timeout: 30_000 });
    await host.waitForTimeout(3000);
  });

  const stoppedAfterSec = (Date.now() - recordingSince) / 1000;
  await host.getByTestId("stop-take").click();
  await expectUploadsComplete(host);

  await test.step("uploaded data left the browser storage", async () => {
    for (const row of await host.locator('[data-testid^="local-"][data-complete]').all()) await expect(row).toHaveAttribute("data-local-bytes", "0");
    expect(await chunkFilesOnDevice(host)).toBe(0);
  });

  await endSession(host, []);

  await test.step("no chunk was lost: the collector finalized each track with every byte the recorder wrote, and the files play to the end", async () => {
    // `ok` means the collector holds exactly the bytes the page counted when it finalized (it refuses a finalize with fewer).
    const manifest = await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"] }, minDurationSec: stoppedAfterSec - 4 });
    const hanna = participantByName(manifest, "Hanna");
    for (const track of hanna.tracks) console.log(`S1139 ${track.kind}: ${durationSec(trackFile(sessionId, hanna, track)).toFixed(1)} s for a take of ${stoppedAfterSec.toFixed(1)} s`);
  });

  expect(rooms.uncaughtErrors).toEqual([]);
});

import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  participantByName,
  endSession,
  expectRecordedTracks,
  expectRecording,
  expectVideoFlowing,
  joinCall,
  openPanel,
  keepMicCaptures,
  launchE2EBrowser,
  liveMicCaptures,
  pidOf,
  prepareRecorder,
  expectHearing,
  removeE2EData,
  removeOpfs,
  startTake,
  stopTake,
} from "../support/room-e2e.js";

// A device that cannot record (here: a Chrome whose origin private file system is taken away, like Safari or a phone of the time) is
// not turned away: it takes part in the conversation only (ADR 0001, D7), is never part of a take, and costs the recording nothing.

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(300_000);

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

test("a guest who cannot record joins the conversation only: visible as call only, outside the take and the manifest", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { init: [removeOpfs, keepMicCaptures] });
  const bartekId = pidOf(2, "Bartek");
  expect(await bartek.evaluate(() => typeof navigator.storage.getDirectory), "the guest's browser has no OPFS").toBe("undefined");

  // ---- the page is not refused: the conversation card and the notice, nothing of the recording ----
  await expect(bartek.getByTestId("call-only-notice")).toBeVisible();
  await expect(bartek.getByTestId("call-join")).toBeVisible();
  await expect(bartek.getByTestId("join-conversation")).toBeVisible();
  for (const hidden of ["unsupported", "prepare-card", "take-card", "start-recording", "rec-badge", "people-panel", "local-recordings"]) {
    await expect(bartek.getByTestId(hidden), `${hidden} on a device that is not recorded`).toBeHidden();
  }

  // ---- the host is ready and in the conversation; the guest joins with one click (the microphone is asked for there) ----
  // The host has headphones, so the call shares the recorder's raw microphone. Without them the call sends a processed capture, and all
  // the participants of these specs sit in one Chrome with the same fake beep: the echo canceller of one side hears the other's beep as
  // its own echo and, a while into the call, removes it, so a check late in the call would hear silence that no person would have.
  await prepareRecorder(host, "confirm");
  await joinCall(host);
  await bartek.getByTestId("join-conversation").click();
  await expect(bartek.getByTestId("call-leave")).toBeVisible({ timeout: 30_000 });
  await expect(bartek.getByTestId("call-only-notice")).toBeVisible();
  await expect(bartek.getByTestId("call-grid").locator('[data-testid^="call-tile-camera-"]')).toHaveCount(2);
  await expect(bartek.getByTestId(`call-tile-camera-${pidOf(1, "Hanna")}`)).toHaveAttribute("data-video", "true");
  await expect(host.getByTestId(`call-tile-camera-${bartekId}`)).toHaveAttribute("data-video", "true");
  await expect(bartek.getByTestId("call-mute")).toHaveAttribute("aria-label", "Mute"); // joined unmuted: there is no recording to protect, so no headphones question
  await expect(bartek.getByTestId("take-card")).toBeHidden();
  // the call mic of a device that is not recorded is the processed capture
  expect((await liveMicCaptures(bartek)).map((capture) => capture.echoCancellation)).toEqual([true]);

  // ---- the host sees him as call only; they hear and see each other ----
  await openPanel(host, "people");
  const row = host.getByTestId(`roster-${bartekId}`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("data-readiness", "callOnly");
  await expect(row).toContainText("call only");
  await expect(host.getByTestId(`ready-${bartekId}`)).toHaveAttribute("data-readiness", "callOnly");
  await expectHearing(host, "the host hears the guest");
  await expectHearing(bartek, "the guest hears the host");
  await expectVideoFlowing(bartek);

  // ---- a take: the host records, the guest sees no take UI and records nothing ----
  await startTake(host);
  await expectRecording([host]);
  await host.waitForTimeout(8000);
  await expect(bartek.getByTestId("take-banner")).toBeHidden();
  await expect(bartek.getByTestId("take-card")).toBeHidden();
  await expect(bartek.getByTestId("rec-badge")).toBeHidden();
  await expect(bartek.getByTestId("start-recording")).toBeHidden();
  await expect(bartek.getByTestId("call-leave")).toBeVisible();
  await expect(row).toHaveAttribute("data-readiness", "callOnly"); // still not "ready" or "recording"
  await stopTake(host);
  await expectVideoFlowing(bartek);
  await expectHearing(bartek, "the guest still hears the host after the take");

  // ---- the end: the conversation of the guest ends with the session, the manifest is the host's alone, the host's recording is whole ----
  await endSession(host, []);
  await expect(bartek.getByTestId("call-join")).toBeHidden({ timeout: 30_000 });
  await expect(bartek.getByTestId("call-leave")).toBeHidden();
  const manifest = await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"] }, minDurationSec: 6 });
  // The manifest lists whoever held a seat (with their tracks), so the call-only guest may appear: with nothing recorded, and not as a recorder of the take.
  expect(participantByName(manifest, "Bartek").tracks, "nothing of the call-only guest is recorded").toEqual([]);
  expect(manifest.participants.flatMap((participant) => participant.tracks).length, "only the host's audio and camera").toBe(2);
  expect(manifest.takes?.map((take) => take.number)).toEqual([1]);
  expect(rooms.uncaughtErrors).toEqual([]);
});

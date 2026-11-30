import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  countDisplayCaptures,
  displayCaptureCount,
  endSession,
  expectBackInConversation,
  expectCallTiles,
  expectRecordedTracks,
  expectRecording,
  joinCall,
  openPanel,
  launchE2EBrowser,
  participantByName,
  pidOf,
  prepareRecorder,
  removeE2EData,
  shareScreen,
  startTake,
  stopTake,
} from "../support/room-e2e.js";

// A screen share belongs to the conversation, not to a take (ADR 0001, D8): it starts before a take, is recorded from the same capture
// when a take starts (the person answers the browser's picker once), goes on when the take stops, and ends only when they stop it.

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

test("a screen shared before the take is recorded from the same capture, outlives the take and ends when the guest stops it", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { init: [countDisplayCaptures] });
  const bartekScreen = `call-tile-screen-${pidOf(2, "Bartek")}`;
  await prepareRecorder(host);
  await prepareRecorder(bartek);
  await joinCall(host);
  await joinCall(bartek);
  await expectCallTiles([host, bartek], 2);

  // ---- no take yet: the guest shares, the host sees the screen as a tile, the guest does not see their own ----
  await shareScreen(bartek);
  await expect(host.getByTestId(bartekScreen)).toBeVisible({ timeout: 30_000 });
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-video", "true", { timeout: 30_000 });
  await expect(bartek.getByTestId(bartekScreen)).toHaveCount(0);
  await expect(bartek.getByTestId("rec-badge")).toBeHidden(); // sharing is not recording
  expect(await displayCaptureCount(bartek), "one picker for the share").toBe(1);

  // ---- the take starts while he shares: his screen is recorded from that same share, without asking again ----
  await startTake(host);
  await expectRecording([host, bartek]);
  await openPanel(bartek, "recording");
  await expect(bartek.getByTestId("track-screen")).toBeVisible({ timeout: 30_000 }); // a screen recording runs next to audio and camera
  await expect(bartek.getByTestId("stop-sharing")).toBeEnabled();
  expect(await displayCaptureCount(bartek), "the take did not open a second picker").toBe(1);
  await expect(host.getByTestId(bartekScreen)).toBeVisible();
  await host.waitForTimeout(6000);

  // ---- the take stops: the recording ends, the share goes on ----
  await stopTake(host);
  await expectBackInConversation([host, bartek], 2);
  await expect(bartek.getByTestId("stop-sharing")).toBeEnabled();
  await expect(bartek.getByTestId("share-screen")).toHaveCount(0);
  await expect(host.getByTestId(bartekScreen)).toBeVisible();
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-video", "true");
  await bartek.waitForTimeout(2000);
  await expect(host.getByTestId(bartekScreen)).toBeVisible(); // still there a while after the take

  // ---- he stops sharing: the tile goes, the picker was opened once in all ----
  await bartek.getByTestId("stop-sharing").click();
  await expect(bartek.getByTestId("share-screen")).toBeEnabled();
  await expect(host.getByTestId(bartekScreen)).toHaveCount(0, { timeout: 30_000 });
  expect(await displayCaptureCount(bartek), "the whole conversation used one picker").toBe(1);

  await endSession(host, [bartek]);
  const manifest = await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera", "screen"] },
    minDurationSec: 4,
  });
  const screen = participantByName(manifest, "Bartek").tracks.find((track) => track.kind === "screen");
  expect(screen?.endReason, "the screen segment ended with the take, not with the share").toBe("takeStopped");
  expect(screen?.segment).toBe(1);
  expect(rooms.uncaughtErrors).toEqual([]);
});

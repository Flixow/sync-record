import { type Browser, expect, test } from "@playwright/test";
import { liveKitIsUp, killLiveKit, startLiveKit } from "../support/livekit-control.js";
import {
  RoomHarness,
  expectCallTiles,
  expectRecordedTracks,
  joinCall,
  launchE2EBrowser,
  prepareRecorder,
  removeE2EData,
  startRecording,
  stopTakeAndEndSession,
} from "../support/room-e2e.js";

// Invariant I1 of docs/adr/0001-conversation-layer.md: a dead media server never stops, delays or alters a recorder.
// The real livekit-server is killed (SIGKILL, like a crash) in the middle of a take.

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
  await startLiveKit(); // whatever the test did, the next spec gets a media server
  await rooms.finish();
});

test("the media server dies mid-take: both recordings stay complete and the call card says the conversation was closed", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en");
  const guestSeat = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en");
  const { page: host, sessionId } = hostSeat;
  const { page: guest } = guestSeat;

  await prepareRecorder(host);
  await prepareRecorder(guest);
  await joinCall(host);
  await joinCall(guest);
  await expectCallTiles([host, guest], 2);

  await startRecording(guest, "guest, call joined");
  await startRecording(host, "host, call joined");
  const recordingSince = Date.now();
  await host.waitForTimeout(3000);

  // ---- the media server is killed: each client reports the closed conversation (after its reconnect attempts), nobody throws ----
  await killLiveKit();
  expect(await liveKitIsUp()).toBe(false);
  for (const page of [host, guest]) {
    await expect(page.getByTestId("call-error")).toContainText(/conversation connection was closed/, { timeout: 120_000 });
    await expect(page.getByTestId("call-join")).toBeVisible(); // joining again is offered
    await expect(page.getByTestId("rec-badge")).toBeVisible(); // ... and the recorder never noticed
  }
  await host.waitForTimeout(6000); // the take goes on without a conversation

  // ---- the server comes back: the same person joins again, the recording is still the one that never stopped ----
  await startLiveKit();
  expect(await liveKitIsUp()).toBe(true);
  await joinCall(host);
  await expect(host.getByTestId("call-error")).toHaveCount(0);
  await expect(host.getByTestId("rec-badge")).toBeVisible();
  await host.waitForTimeout(3000);

  const stoppedAfterSec = (Date.now() - recordingSince) / 1000;
  await stopTakeAndEndSession(host, [guest]);

  // Both recordings cover the whole take, including the time with no media server, and are not silent or black at their end.
  await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera"] },
    minDurationSec: stoppedAfterSec - 2,
  });
  expect(rooms.uncaughtErrors).toEqual([]);
});

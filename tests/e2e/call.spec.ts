import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  cameraTiles,
  expectCallTiles,
  expectRecordedTracks,
  joinCall,
  launchE2EBrowser,
  participantByName,
  prepareRecorder,
  shareScreen,
  removeE2EData,
  startTakeTimed,
  stopTakeAndEndSession,
} from "../support/room-e2e.js";

// The conversation next to a take: two browsers with fake devices join a LiveKit room, see each other, mute, switch the camera
// off, leave, and the recorded tracks of the muted participant are still complete. The media server is the real `livekit-server`
// that playwright.config.ts starts for every run.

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

test("two participants talk in the conversation next to the recording, which is unaffected by mute, camera off and leave", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en");
  const guestSeat = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "pl");
  const { page: host, sessionId } = hostSeat;
  const { page: guest } = guestSeat;

  // ---- the conversation card is there from the start; here the setup is finished first (joining without it is the last test) ----
  await expect(host.getByTestId("call-join")).toBeVisible();
  await prepareRecorder(host);
  await prepareRecorder(guest);
  await expect(host.getByTestId("call-join")).toBeEnabled();
  await expect(guest.getByTestId("call-join")).toContainText("Dołącz do rozmowy"); // Polish interface

  // ---- both join: two tiles each, the other's camera is decoded video, sound arrives ----
  await joinCall(host);
  await expect(host.getByTestId("call-status")).toContainText(/Nobody else/);
  await expect(host.getByTestId("call-mute")).toHaveAttribute("aria-label", "Mute"); // headphones skipped: the call has its own processed microphone, joined unmuted
  await joinCall(guest);
  await expectCallTiles([host, guest], 2);
  const remoteVideo = host.locator('[data-testid="call-tile-camera-p2-bartek"] video');
  await expect.poll(() => remoteVideo.evaluate((video) => (video as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
  await expect(host.locator("audio")).not.toHaveCount(0); // the guest's microphone is subscribed
  await expect(host.getByTestId("call-tile-camera-p1-hanna")).toContainText("host");

  // ---- mute state shows on the other side ----
  await expect(guest.getByTestId("call-mute")).toHaveAttribute("aria-label", "Wycisz");
  await expect(host.getByTestId("call-muted-p2-bartek")).toHaveCount(0);
  await guest.getByTestId("call-mute").click();
  await expect(guest.getByTestId("call-mute")).toHaveAttribute("aria-label", "Włącz mikrofon");
  await expect(host.getByTestId("call-muted-p2-bartek")).toBeVisible();
  await guest.getByTestId("call-mute").click();
  await expect(host.getByTestId("call-muted-p2-bartek")).toHaveCount(0);
  await host.locator("section.card", { has: host.getByTestId("call-grid") }).screenshot({ path: test.info().outputPath("call-grid.png") });

  // ---- a take starts: the conversation goes on, the guest's recorded screen shows up as a tile for the host ----
  await startTakeTimed(host, [host, guest], "call joined");
  await shareScreen(guest); // recorded as a screen track from now on and shown to the others as a tile
  await expect(host.getByTestId("call-tile-screen-p2-bartek")).toBeVisible({ timeout: 30_000 });
  await expect(guest.getByTestId("call-tile-screen-p2-bartek")).toHaveCount(0); // you do not see your own screen back
  await expect(cameraTiles(host)).toHaveCount(2);
  await host.waitForTimeout(3000);
  await host.screenshot({ path: test.info().outputPath("call-during-take.png"), fullPage: true });

  // ---- the host mutes, switches the camera off and leaves the conversation: nothing happens to the recording ----
  await host.getByTestId("call-mute").click(); // mute ...
  await expect(guest.getByTestId("call-muted-p1-hanna")).toBeVisible();
  await host.getByTestId("call-mute").click(); // ... unmute ...
  await expect(guest.getByTestId("call-muted-p1-hanna")).toHaveCount(0);
  await host.getByTestId("call-mute").click(); // ... and mute again: the whole take is recorded while muted in the call or not
  await expect(guest.getByTestId("call-muted-p1-hanna")).toBeVisible();
  await host.getByTestId("call-camera").click();
  await expect(host.getByTestId("call-camera")).toHaveAttribute("aria-label", "Camera on");
  await host.waitForTimeout(3000);
  await host.getByTestId("call-leave").click();
  await expect(host.getByTestId("call-join")).toBeVisible();
  await expect(host.getByTestId("rec-badge")).toBeVisible();
  await expect(guest.getByTestId("call-tile-camera-p1-hanna")).toHaveCount(0);
  await expect(guest.getByTestId("call-status")).toContainText(/Nikogo/);
  await host.waitForTimeout(2000);

  // ---- the host stops the take and ends the session: the guest's conversation ends with it ----
  await stopTakeAndEndSession(host, [guest]);

  // ---- the recorded tracks are complete and not silent or black although the host's call tracks were muted / off ----
  const manifest = await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera", "screen"] },
    minDurationSec: 8, // the take ran about ten seconds from the first click to the stop
  });
  expect(participantByName(manifest, "Hanna").tracks.find((track) => track.kind === "audio")?.endReason).toBe("takeStopped");
});

test("a guest joins the conversation from a fresh page, without finishing the recording setup", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en");
  const { page: guest } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en");

  // nothing of the setup is done: no consent, no headphones answer, the microphone not asked for yet
  await expect(guest.getByTestId("prepare-status")).toHaveAttribute("data-ready", "false");
  await expect(guest.getByTestId("start-recording")).toHaveCount(0); // recording starts only with a take
  await expect(guest.getByTestId("call-join")).toBeEnabled();

  await guest.getByTestId("join-conversation").click(); // the label of the button: the click lands on the button
  await expect(guest.getByTestId("call-leave")).toBeVisible({ timeout: 30_000 });
  await expect(cameraTiles(guest)).toHaveCount(1);
  await expect(guest.getByTestId("call-error")).toBeHidden();

  // joining did not finish the setup for them: recording is still not possible
  await expect(guest.getByTestId("prepare-status")).toHaveAttribute("data-ready", "false");
  await expect(guest.getByTestId("start-recording")).toHaveCount(0);
  await expect(guest.getByTestId("rec-badge")).toBeHidden();
  expect(rooms.uncaughtErrors).toEqual([]);
});

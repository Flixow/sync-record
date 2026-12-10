import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  cameraTiles,
  expectCallTiles,
  expectRecordedTracks,
  joinCall,
  openSetup,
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

  // ---- the host's conversation card is there from the start; the guest came through the pre-join screen and is in the call by itself ----
  await expect(host.getByTestId("call-join")).toBeVisible();
  await prepareRecorder(host);
  await prepareRecorder(guest);
  await expect(host.getByTestId("call-join")).toBeEnabled();
  await expect(guest.getByTestId("call-leave")).toHaveAttribute("aria-label", "Wyjdź z rozmowy"); // Polish interface

  // ---- both are in: two tiles each, the other's camera is decoded video, sound arrives ----
  await joinCall(host);
  await expect(host.getByTestId("call-mute")).toHaveAttribute("aria-label", "Microphone: mute"); // no headphones answer: the call has its own processed microphone, joined unmuted
  await joinCall(guest);
  await expectCallTiles([host, guest], 2);
  const remoteVideo = host.locator('[data-testid="call-tile-camera-p2-bartek"] video');
  await expect.poll(() => remoteVideo.evaluate((video) => (video as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
  await expect(host.locator("audio")).not.toHaveCount(0); // the guest's microphone is subscribed
  await expect(host.getByTestId("call-tile-camera-p1-hanna")).toContainText("host");

  // ---- mute state shows on the other side ----
  await expect(guest.getByTestId("call-mute")).toHaveAttribute("aria-label", "Mikrofon: wycisz");
  await expect(host.getByTestId("call-muted-p2-bartek")).toHaveCount(0);
  await guest.getByTestId("call-mute").click();
  await expect(guest.getByTestId("call-mute")).toHaveAttribute("aria-label", "Mikrofon: włącz");
  await expect(host.getByTestId("call-muted-p2-bartek")).toBeVisible();
  await guest.getByTestId("call-mute").click();
  await expect(host.getByTestId("call-muted-p2-bartek")).toHaveCount(0);
  await host.getByTestId("stage").screenshot({ path: test.info().outputPath("call-stage.png") });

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
  await expect(host.getByTestId("call-camera")).toHaveAttribute("aria-label", "Camera: turn on");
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

test("a guest who follows the link is in the conversation and ready to record with one click, nothing else to do", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en");
  const { page: guest } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en");

  // the pre-join screen did everything: the call is joined, the microphone is open, no consent and no headphones question anywhere
  await expect(guest.getByTestId("call-leave")).toBeVisible({ timeout: 30_000 });
  await expect(cameraTiles(guest)).toHaveCount(1);
  await expect(guest.getByTestId("call-error")).toBeHidden();
  await openSetup(guest);
  await expect(guest.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
  for (const gone of ["consent", "hp-confirm", "hp-skip", "start-recording"]) await expect(guest.getByTestId(gone)).toHaveCount(0); // recording starts only with a take
  await expect(guest.getByTestId("rec-badge")).toBeHidden();
  expect(rooms.uncaughtErrors).toEqual([]);
});

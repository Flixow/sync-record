import { type Browser, expect, test } from "@playwright/test";
import { endSession, expectBackInConversation, expectCallTiles, expectConversationCard, expectRecording, expectRecordedTracks, joinCall, launchE2EBrowser, openPanel, participantByName, prepareRecorder, removeE2EData, RoomHarness, stopTake } from "../support/room-e2e.js";

// The guest's way in (D-8bdd65a592): link, name, one click, the browser's prompt, in the call. No consent boxes and no headphones question; the
// pre-join screen shows the picture and the level of the devices before and during the lobby; and the host's first take starts by itself.

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(240_000);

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

test("the pre-join screen shows the devices, then one click puts the guest in the call", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const context = await rooms.newContext("en");
  const page = await context.newPage();
  await page.goto(hostSeat.invite);

  // the picture, the level meter and the choice of devices are there before the person has joined anything
  await expect(page.getByTestId("camera-preview")).toBeVisible();
  await expect.poll(() => page.getByTestId("camera-preview").evaluate((video) => (video as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
  await expect(page.getByTestId("mic-select")).toBeVisible();
  await expect(page.getByTestId("mic-level")).toBeVisible();
  await expect(page.getByTestId("hp-toggle")).toBeVisible(); // optional
  for (const gone of ["consent", "hp-confirm", "hp-skip"]) await expect(page.getByTestId(gone)).toHaveCount(0);
  await expect(page.getByTestId("join-submit")).toHaveText("Join");

  await page.getByTestId("join-name").fill("Bartek");
  await page.getByTestId("join-submit").click();
  await expect(page.getByTestId("session-id")).toBeVisible();
  await expect(page.getByTestId("call-leave")).toBeVisible({ timeout: 30_000 }); // in the call without another click
  await openPanel(page, "setup");
  await expect(page.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
  await expect(page.getByTestId("call-error")).toBeHidden();
});

test("a guest who asks to join sees and hears their devices while waiting, and is in the call when let in", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { page: host } = hostSeat;
  await openPanel(host, "people");
  await host.getByTestId("toggle-lobby").check();
  await expect(host.getByTestId("toggle-lobby")).toBeChecked();

  const context = await rooms.newContext("en");
  const page = await context.newPage();
  await page.goto(hostSeat.invite);
  await expect(page.getByTestId("join-submit")).toHaveText("Ask to join");
  await page.getByTestId("join-name").fill("Bartek");
  await page.getByTestId("join-submit").click();

  await expect(page.getByTestId("membership-title")).toHaveText("Waiting to be let in");
  const devices = page.getByTestId("lobby-devices");
  await expect(devices.getByTestId("camera-preview")).toBeVisible();
  await expect.poll(() => devices.getByTestId("camera-preview").evaluate((video) => (video as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
  await expect(devices.getByTestId("mic-select")).toBeVisible();

  await host.getByTestId("admit-p2-bartek").click();
  await expect(page.getByTestId("call-leave")).toBeVisible({ timeout: 30_000 }); // the call opens by itself
  await expect(page.getByTestId("membership-title")).toBeHidden();
  await openPanel(page, "setup");
  await expect(page.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
});

test("the first take starts when the second person joins, the guest records by itself, and the host can switch it off", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { page: host, sessionId } = hostSeat;
  await prepareRecorder(host);
  await joinCall(host);
  await openPanel(host, "people");
  await expect(host.getByTestId("toggle-auto-take")).not.toBeChecked(); // this run's collector starts sessions with it off (playwright.config.ts)
  await host.getByTestId("toggle-auto-take").check();
  await expect(host.getByTestId("toggle-auto-take")).toBeChecked();

  // alone in the room nothing starts
  await host.waitForTimeout(2000);
  await expect(host.getByTestId("rec-badge")).toBeHidden();

  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  await expectRecording([host, bartek]);
  await expectCallTiles([host, bartek], 2);
  await host.waitForTimeout(6000);
  await stopTake(host);
  await expectBackInConversation([host, bartek], 2);

  // one take only: a third person arriving after the stop does not start another
  const { page: celina } = await rooms.joinAsGuest(hostSeat.invite, "Celina");
  await expectConversationCard(celina);
  await host.waitForTimeout(4000);
  await expect(host.getByTestId("rec-badge")).toBeHidden();
  await expect(host.getByTestId("start-take")).toBeVisible();

  await endSession(host, [bartek]);
  await expect(celina.getByTestId("session-ended")).toBeVisible({ timeout: 30_000 });
  const manifest = await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera"] }, minDurationSec: 4 });
  expect(manifest.takes?.map((take) => take.number)).toEqual([1]);
  expect(participantByName(manifest, "Celina").tracks, "the third person arrived after the take and recorded nothing").toEqual([]);
  expect(rooms.uncaughtErrors).toEqual([]);
});

test("with auto take off the second person's arrival starts nothing", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { page: host } = hostSeat;
  await prepareRecorder(host);
  await openPanel(host, "people");
  await expect(host.getByTestId("toggle-auto-take")).not.toBeChecked();
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  await expectConversationCard(bartek);
  await host.waitForTimeout(5000);
  await expect(host.getByTestId("rec-badge")).toBeHidden();
  await expect(bartek.getByTestId("rec-badge")).toBeHidden();
  await expect(host.getByTestId("start-take")).toBeVisible();
});

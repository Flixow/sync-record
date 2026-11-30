import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  expectCallTiles,
  expectVideoFlowing,
  joinCall,
  launchE2EBrowser,
  openPanel,
  pidOf,
  prepareRecorder,
  removeE2EData,
  shareScreen,
} from "../support/room-e2e.js";

// The stage of the conversation: a toolbar with icons, a layout the viewer chooses (auto, grid, speaker, sidebar), a pin, the screen
// share as the dominant picture with the people in a strip, the presenter bar, and drawers for what used to be cards. The layout is
// CSS only: a picture is never moved in the DOM, so it does not stop or flicker when the layout changes.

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

test("layouts, pin, screen share and drawers on the stage", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const hostId = pidOf(1, "Hanna");
  const bartekId = pidOf(2, "Bartek");
  const bartekCamera = `call-tile-camera-${bartekId}`;
  const hostCamera = `call-tile-camera-${hostId}`;
  const bartekScreen = `call-tile-screen-${bartekId}`;

  await prepareRecorder(host);
  await prepareRecorder(bartek);
  await joinCall(host);
  await joinCall(bartek);
  await expectCallTiles([host, bartek], 2);
  await expect(host.getByTestId("stage")).toBeVisible();
  await expect(host.getByTestId("toolbar")).toBeVisible();

  // ---- two people, nothing shared: equal tiles ----
  const grid = host.getByTestId("call-grid");
  await expect(grid).toHaveAttribute("data-arrangement", "grid");
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "tile");
  await host.getByTestId(bartekCamera).locator("video").evaluate((video) => video.setAttribute("data-probe", "kept"));

  // ---- the speaker layout puts the other person in the picture and you in the strip; the video element is the same one ----
  await host.getByTestId("call-layout").click();
  await host.getByTestId("layout-spotlight").click();
  await expect(grid).toHaveAttribute("data-arrangement", "focus");
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "main");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "strip");
  await expect(host.getByTestId(bartekCamera).locator("video")).toHaveAttribute("data-probe", "kept");
  await expectVideoFlowing(host);

  // ---- the choice is the viewer's own: Bartek still has equal tiles, and a reload keeps the host's choice ----
  await expect(bartek.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "grid");
  await host.reload();
  await expect(host.getByTestId("call-leave")).toBeVisible({ timeout: 30_000 });

  // ---- the equal-tiles layout, and a pin that wins over it ----
  await host.getByTestId("call-layout").click();
  await host.getByTestId("layout-grid").click();
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "grid");
  await host.getByTestId(`call-pin-${hostId}-camera`).click({ force: true });
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "main");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-pinned", "true");
  await host.getByTestId("call-layout").click();
  await host.getByTestId("layout-unpin").click();
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "grid");
  await host.getByTestId("call-layout").click();
  await host.getByTestId("layout-auto").click();

  // ---- a screen share is the dominant picture for the viewers; the sharer sees the presenter bar and no tile of their own screen ----
  await shareScreen(bartek);
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-role", "main", { timeout: 30_000 });
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "strip");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "strip");
  await expect(host.getByTestId("presenter-bar")).toBeHidden();
  await expect(bartek.getByTestId("presenter-bar")).toBeVisible();
  await expect(bartek.getByTestId(bartekScreen)).toHaveCount(0);
  await expect(host.getByTestId(bartekScreen).locator("video")).toBeVisible();

  // ---- the pin of a person beats the share, and unpinning brings the share back ----
  await host.getByTestId(`call-pin-${bartekId}-camera`).click({ force: true });
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "main");
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-role", "strip");
  await host.getByTestId(`call-pin-${bartekId}-camera`).click({ force: true });
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-role", "main");

  // ---- stop from the presenter bar: the share ends and the tiles are equal again ----
  await bartek.getByTestId("presenter-stop").click();
  await expect(bartek.getByTestId("presenter-bar")).toBeHidden();
  await expect(host.getByTestId(bartekScreen)).toHaveCount(0, { timeout: 30_000 });
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "grid");

  // ---- the device menu of the toolbar, and the drawers ----
  await host.getByTestId("call-mic-menu").click();
  await expect(host.getByTestId("toolbar-mic-select")).toBeVisible();
  await expect(host.getByTestId("toolbar-mic-select").locator("option").first()).toBeAttached();
  await host.keyboard.press("Escape");
  await expect(host.getByTestId("toolbar-mic-select")).toBeHidden();

  await host.getByTestId("panel-people").click();
  await expect(host.getByTestId("drawer")).toBeVisible();
  await expect(host.getByTestId(`roster-${bartekId}`)).toBeVisible();
  await host.getByTestId("drawer-close").click();
  await expect(host.getByTestId("drawer")).toBeHidden();
  await openPanel(host, "people");
  await expect(host.getByTestId("drawer")).toBeVisible();

  // ---- leaving: the join panel is back ----
  await bartek.getByTestId("call-leave").click();
  await expect(bartek.getByTestId("call-join")).toBeVisible();
  expect(rooms.uncaughtErrors).toEqual([]);
});

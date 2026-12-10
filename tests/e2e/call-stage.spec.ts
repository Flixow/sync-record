import path from "node:path";
import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  expectCallTiles,
  expectVideoFlowing,
  joinCall,
  launchE2EBrowser,
  openMoreMenu,
  openPanel,
  pidOf,
  prepareRecorder,
  removeE2EData,
  shareScreen,
} from "../support/room-e2e.js";

// The stage of the conversation: a dock with icons and labels, a layout the viewer chooses (auto, grid, speaker, sidebar), a pin, the
// screen share as the dominant picture with the people in a strip, the presenter bar, and a panel card for what used to be cards. The
// automatic layout is the floating one: the other person fills the window and your own picture floats in the corner. The layout is
// CSS only: a picture is never moved in the DOM, so it does not stop or flicker when the layout changes.

/** Where a screenshot goes: `E2E_SHOTS_DIR` when set (to keep them for a report), else the output of the test. */
const shotPath = (name: string): string => (process.env.E2E_SHOTS_DIR ? path.join(process.env.E2E_SHOTS_DIR, name) : test.info().outputPath(name));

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
  await expect(host.getByTestId("drawer")).toBeHidden(); // no card, no panel in the way: the stage has the whole window

  // ---- two people, nothing shared: the other person fills the stage, your own picture floats in the corner ----
  const grid = host.getByTestId("call-grid");
  await expect(grid).toHaveAttribute("data-arrangement", "focus");
  await expect(grid).toHaveAttribute("data-side", "auto");
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "main");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "strip");
  await expect(bartek.getByTestId(hostCamera)).toHaveAttribute("data-role", "main");
  await host.getByTestId(bartekCamera).locator("video").evaluate((video) => video.setAttribute("data-probe", "kept"));
  await host.screenshot({ path: shotPath("stage-floating.png") });

  // ---- the equal-tiles layout, from the "more" menu; the video element is the same one ----
  await (await openMoreMenu(host)).getByTestId("layout-grid").click();
  await expect(grid).toHaveAttribute("data-arrangement", "grid");
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "tile");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "tile");
  await expect(host.getByTestId(bartekCamera).locator("video")).toHaveAttribute("data-probe", "kept");
  await expectVideoFlowing(host);
  await host.screenshot({ path: shotPath("stage-tiles.png") });

  // ---- the choice is the viewer's own: Bartek still has the floating layout, and a reload keeps the host's choice ----
  await expect(bartek.getByTestId("call-grid")).toHaveAttribute("data-side", "auto");
  await host.reload();
  await joinCall(host);
  await expectCallTiles([host, bartek], 2);
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "grid");

  // ---- the speaker layout puts the other person in the picture and you in the strip below it ----
  await (await openMoreMenu(host)).getByTestId("layout-spotlight").click();
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "focus");
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-side", "bottom");
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "main");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "strip");

  // ---- equal tiles again, and a pin that wins over them ----
  await (await openMoreMenu(host)).getByTestId("layout-grid").click();
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "grid");
  await host.getByTestId(`call-pin-${hostId}-camera`).click({ force: true });
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "main");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-pinned", "true");
  await (await openMoreMenu(host)).getByTestId("layout-unpin").click();
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "grid");
  await (await openMoreMenu(host)).getByTestId("layout-auto").click();
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-side", "auto");

  // ---- a screen share is the dominant picture for the viewers; the sharer sees the presenter bar and no tile of their own screen ----
  await shareScreen(bartek);
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-role", "main", { timeout: 30_000 });
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "strip");
  await expect(host.getByTestId(hostCamera)).toHaveAttribute("data-role", "strip");
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-side", "right"); // the people beside the slides, not floating over them
  await expect(host.getByTestId("presenter-bar")).toBeHidden();
  await expect(bartek.getByTestId("presenter-bar")).toBeVisible();
  await expect(bartek.getByTestId(bartekScreen)).toHaveCount(0);
  await expect(host.getByTestId(bartekScreen).locator("video")).toBeVisible();
  await host.screenshot({ path: shotPath("stage-share-host.png") });
  await bartek.screenshot({ path: shotPath("stage-share-presenter.png") });

  // ---- the pin of a person beats the share, and unpinning brings the share back ----
  await host.getByTestId(`call-pin-${bartekId}-camera`).click({ force: true });
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "main");
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-role", "strip");
  await host.getByTestId(`call-pin-${bartekId}-camera`).click({ force: true });
  await expect(host.getByTestId(bartekScreen)).toHaveAttribute("data-role", "main");

  // ---- stop from the presenter bar: the share ends and the other person fills the stage again ----
  await bartek.getByTestId("presenter-stop").click();
  await expect(bartek.getByTestId("presenter-bar")).toBeHidden();
  await expect(host.getByTestId(bartekScreen)).toHaveCount(0, { timeout: 30_000 });
  await expect(host.getByTestId("call-grid")).toHaveAttribute("data-arrangement", "focus");
  await expect(host.getByTestId(bartekCamera)).toHaveAttribute("data-role", "main");

  // ---- the device menu of the toolbar, and the drawers ----
  await host.getByTestId("call-devices").click();
  await expect(host.getByTestId("mic-select")).toBeVisible();
  await expect(host.getByTestId("mic-select").locator("option").first()).toBeAttached();
  await expect(host.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
  await host.keyboard.press("Escape");
  await expect(host.getByTestId("mic-select")).toBeHidden();

  await host.getByTestId("panel-people").click();
  await expect(host.getByTestId("drawer")).toBeVisible();
  await expect(host.getByTestId(`roster-${bartekId}`)).toBeVisible();
  await host.screenshot({ path: shotPath("stage-people-drawer.png") });
  await host.getByTestId("drawer-close").click();
  await expect(host.getByTestId("drawer")).toBeHidden();
  await openPanel(host, "people");
  await expect(host.getByTestId("drawer")).toBeVisible();

  // ---- leaving: the join panel is back ----
  await bartek.getByTestId("call-leave").click();
  await expect(bartek.getByTestId("call-join")).toBeVisible();
  expect(rooms.uncaughtErrors).toEqual([]);
});

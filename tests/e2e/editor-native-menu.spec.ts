import { chromium, expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openStep, prepareEpisode } from "../support/project-page.js";

// The editor never shows the browser's own context menu: not on a scene, in the gaps, on the lane labels, the player, the inspector or the
// editor's own menu. Text fields keep the native one.
const SID = "editor-native-menu-0001";
const HOST = "p1-ala";
const DURATION_SEC = 60;
const BOB_AT_MS = 25_000;

let browser: Browser;

const dropFixtures = async (): Promise<void> => {
  await rm(path.join(E2E_DATA_DIR, "session", SID), { recursive: true, force: true });
  await rm(path.join(E2E_DATA_DIR, "post", SID), { recursive: true, force: true });
};

test.beforeAll(async () => {
  browser = process.env.E2E_CDP_URL ? await chromium.connectOverCDP(process.env.E2E_CDP_URL) : await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined });
  await dropFixtures();
  await makeSyntheticSession({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    durationSec: DURATION_SEC,
    participants: [
      { name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true },
      { name: "Bob Builder", startOffsetMs: BOB_AT_MS, audioPpm: 0, clientClockPpm: 0, camera: false },
    ],
    eventsMs: [30_000, 40_000, 50_000],
    cameraSize: "640x360",
  });
});

test.afterAll(async () => {
  await browser?.close();
  await dropFixtures();
});

async function pointAt(page: Page, lane: Locator, ms: number): Promise<{ x: number; y: number }> {
  const content = page.getByTestId("pj-tl-content");
  await lane.scrollIntoViewIfNeeded();
  const pps = Number(await content.getAttribute("data-pps"));
  const box = await content.boundingBox();
  const laneBox = await lane.boundingBox();
  if (!box || !laneBox) throw new Error("the timeline is not on screen");
  return { x: box.x + (ms / 1000) * pps, y: laneBox.y + laneBox.height / 2 };
}

test("a right click on the editor never opens the native menu, and the own menu opens alone", async () => {
  test.setTimeout(240_000);
  const baseURL = test.info().project.use.baseURL ?? "";
  const context = await browser.newContext({ baseURL, viewport: { width: 1400, height: 1100 } });
  context.setDefaultTimeout(30_000);
  const token = issueToken(E2E_SECRET, { sid: SID, role: "participant", pid: HOST, host: true, exp: Date.now() + 3_600_000 });
  await context.addInitScript(
    ([sid, credentials]) => {
      try {
        localStorage.setItem(`syncrecord.session.${sid}`, JSON.stringify(credentials));
        localStorage.setItem("syncrecord.lang", "en");
      } catch {
        // an opaque origin has no storage
      }
      // the last verdict of every contextmenu event, read after all the page's handlers ran (a bubbling listener on the window)
      (window as unknown as { __ctx: boolean[] }).__ctx = [];
      window.addEventListener("contextmenu", (event) => (window as unknown as { __ctx: boolean[] }).__ctx.push(event.defaultPrevented));
    },
    [SID, { participantId: HOST, participantToken: token, name: "Ala", host: true }] as const,
  );
  const page = await context.newPage();
  const lastPrevented = (): Promise<boolean | undefined> => page.evaluate(() => (window as unknown as { __ctx: boolean[] }).__ctx.at(-1));
  const rightClickAt = async (x: number, y: number): Promise<void> => {
    await page.mouse.click(x, y, { button: "right" });
  };
  const rightClick = async (target: Locator, position?: { x: number; y: number }): Promise<void> => {
    await target.scrollIntoViewIfNeeded();
    await target.click({ button: "right", position, force: true });
  };
  const menu = page.getByTestId("ctx-menu");
  // Escape closes a submenu first (the pointer may rest on a row that has one), then the menu
  const closeMenu = async (): Promise<void> => {
    for (let i = 0; i < 3 && (await menu.count()) > 0; i++) await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  };

  await page.goto(`/project/${SID}`);
  await page.getByTestId("pj-create").click();
  await prepareEpisode(page);
  await openStep(page, "episode");
  await expect(page.getByTestId("pj-tl")).toBeVisible();

  await test.step("a scene: the own menu opens and the native one does not", async () => {
    const at = await pointAt(page, page.getByTestId("pj-tl-picture"), 36_000);
    await rightClickAt(at.x, at.y);
    await expect(menu).toBeVisible();
    expect(await lastPrevented()).toBe(true);
    await expect(menu).toHaveCount(1);
  });

  await test.step("the own menu is no hole: a right click on it opens nothing native", async () => {
    const box = await menu.boundingBox();
    if (!box) throw new Error("the menu has no box");
    await rightClickAt(box.x + box.width / 2, box.y + 2);
    expect(await lastPrevented()).toBe(true);
    await expect(menu).toBeVisible();
    await closeMenu();
  });

  await test.step("an empty stretch of the timeline (the sound lane): the own menu, not the native one", async () => {
    const at = await pointAt(page, page.getByTestId("pj-tl-sound"), 5_000);
    await rightClickAt(at.x, at.y);
    await expect(menu).toBeVisible();
    expect(await lastPrevented()).toBe(true);
    await closeMenu();
  });

  await test.step("surfaces with no own menu show nothing", async () => {
    const surfaces: [string, Locator][] = [
      ["lane labels", page.locator(".etl-labels")],
      ["player", page.getByTestId("pj-stage-card")],
      ["inspector", page.getByTestId("pj-inspector")],
      ["timeline dock", page.getByTestId("pj-tl-section")],
    ];
    for (const [name, surface] of surfaces) {
      await rightClick(surface, { x: 4, y: 4 });
      expect(await lastPrevented(), name).toBe(true);
      await expect(menu, name).toBeHidden();
    }
  });

  await test.step("a text field keeps the native menu", async () => {
    const search = page.getByTestId("pj-search");
    await rightClick(search);
    expect(await lastPrevented()).toBe(false);
  });
});

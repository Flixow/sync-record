import { chromium, expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openStep, prepareEpisode } from "../support/project-page.js";

// Ala records from the start, Bob arrives after 25 s: preparing the episode cuts the first 22 s (3 s pre-roll stay) by itself. The
// timeline then takes cuts anywhere: a dragged stretch and Delete, I and O, the edges of a cut, a right click menu and a split.
const SID = "timeline-cuts-0001";
const HOST = "p1-ala";
const DURATION_SEC = 60;
const BOB_AT_MS = 25_000;
const LEAD_IN_MS = BOB_AT_MS - 3000;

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

async function dragAcross(page: Page, lane: Locator, fromMs: number, toMs: number): Promise<void> {
  const from = await pointAt(page, lane, fromMs);
  const to = await pointAt(page, lane, toMs);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

test("the wait before the guest is cut by itself, cuts can be made anywhere on the timeline and the right click opens the actions", async () => {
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
    },
    [SID, { participantId: HOST, participantToken: token, name: "Ala", host: true }] as const,
  );
  const page = await context.newPage();
  const removed = page.getByTestId("pj-tl-removed");
  const kept = page.getByTestId("pj-ed-kept");
  const keptMs = async (): Promise<number> => Number(await kept.getAttribute("data-kept-ms"));
  const picture = page.getByTestId("pj-tl-picture");
  const scenes = page.getByTestId("pj-tl-scene");
  const lanes = page.getByTestId("pj-tl-lanes");

  await page.goto(`/project/${SID}`);
  await page.getByTestId("pj-create").click();
  await prepareEpisode(page);
  await openStep(page, "episode");
  await expect(page.getByTestId("pj-tl")).toBeVisible();

  await test.step("the lead-in is cut by itself and the banner says so", async () => {
    await expect(page.getByTestId("pj-tl-trim")).toBeVisible();
    await expect(page.getByTestId("pj-tl-trim-text")).toContainText("0:22");
    await expect(removed).toHaveCount(1);
    await expect(removed).toHaveAttribute("data-start", "0");
    await expect(removed).toHaveAttribute("data-end", String(LEAD_IN_MS));
    await expect.poll(keptMs).toBeCloseTo(DURATION_SEC * 1000 - LEAD_IN_MS, -2);
    await page.getByTestId("pj-tl").screenshot({ path: process.env.TIMELINE_TRIM_SHOT ?? path.join(E2E_DATA_DIR, "timeline-trim.png") });
  });

  await test.step("Restore puts the wait back in one step, and one undo cuts it again; the trim survives a reload", async () => {
    await page.getByTestId("pj-tl-trim-restore").click();
    await expect(removed).toHaveCount(0);
    await expect(page.getByTestId("pj-tl-trim")).toBeHidden();
    await expect.poll(keptMs).toBeCloseTo(DURATION_SEC * 1000, -2);
    await page.getByTestId("pj-ed-undo").click();
    await expect(removed).toHaveCount(1);
    await expect(page.getByTestId("pj-ed-save")).toHaveAttribute("data-status", "saved");
    await page.reload();
    await openStep(page, "episode");
    await expect(page.getByTestId("pj-tl-trim")).toBeVisible();
    await expect(removed).toHaveCount(1);
  });

  await test.step("a dragged stretch is cut with Delete, without a transcript word in sight", async () => {
    await dragAcross(page, page.getByTestId("pj-tl-sound"), 40_000, 44_000);
    await expect(page.getByTestId("pj-tl-selection")).toBeVisible();
    await lanes.focus();
    await page.keyboard.press("Delete");
    await expect(removed).toHaveCount(2);
    await expect(page.getByTestId("pj-tl-selection")).toBeHidden();
    await expect.poll(keptMs).toBeCloseTo(DURATION_SEC * 1000 - LEAD_IN_MS - 4000, -2);
  });

  await test.step("the edge of a cut can be dragged", async () => {
    const block = removed.nth(1);
    const before = Number(await block.getAttribute("data-end"));
    const handle = block.getByTestId("pj-tl-handle-e");
    const box = await handle.boundingBox();
    if (!box) throw new Error("the handle is not on screen");
    await page.mouse.move(box.x + box.width / 2, box.y + 6);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + 6, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => Number(await removed.nth(1).getAttribute("data-end"))).toBeGreaterThan(before + 1000);
  });

  await test.step("Enter on a cut stretch puts it back", async () => {
    await removed.nth(1).focus();
    await page.keyboard.press("Enter");
    await expect(removed).toHaveCount(1);
  });

  await test.step("I and O mark a stretch at the playhead", async () => {
    await page.getByTestId("pj-tl-scrub").fill("46000");
    await expect.poll(async () => Number(await page.getByTestId("pj-tl-playhead").getAttribute("data-ms"))).toBe(46_000);
    await lanes.focus();
    await page.keyboard.press("i");
    await expect(page.getByTestId("pj-tl-mark")).toBeVisible();
    await page.getByTestId("pj-tl-scrub").fill("49000");
    await lanes.focus();
    await page.keyboard.press("o");
    await expect(page.getByTestId("pj-tl-selection")).toHaveAttribute("data-start", "46000");
    await expect(page.getByTestId("pj-tl-selection")).toHaveAttribute("data-end", "49000");
    await page.getByTestId("pj-tl-cut").click();
    await expect(removed).toHaveCount(2);
  });

  await test.step("a right click on a scene selects it and opens the scene actions; Split here divides it", async () => {
    const before = await scenes.count();
    const at = await pointAt(page, picture, 36_000);
    await page.mouse.click(at.x, at.y, { button: "right" });
    const menu = page.getByTestId("ctx-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Show source" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Layout" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Cut from the episode" })).toBeEnabled();
    await expect(page.getByTestId("pj-tl-selection")).toBeVisible();
    await menu.getByTestId("ctx-split").click();
    await expect(menu).toBeHidden();
    await expect.poll(() => scenes.count()).toBe(before + 1);
    await expect(page.getByTestId("pj-tl-save")).toHaveAttribute("data-status", "saved");
    await page.reload();
    await openStep(page, "episode");
    await expect.poll(() => scenes.count()).toBe(before + 1);
  });

  await test.step("the menu is a keyboard menu: arrows, a submenu and Escape", async () => {
    const at = await pointAt(page, picture, 33_000);
    await page.mouse.click(at.x, at.y, { button: "right" });
    const menu = page.getByTestId("ctx-menu");
    await expect(menu.getByRole("menuitem", { name: "Show source" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("ctx-submenu")).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByTestId("ctx-submenu")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(lanes).toBeFocused();
  });

  await test.step("a right click on a cut stretch offers Restore", async () => {
    const block = removed.first();
    const box = await block.boundingBox();
    if (!box) throw new Error("the cut is not on screen");
    await page.mouse.click(box.x + box.width / 2, box.y + 10, { button: "right" });
    const menu = page.getByTestId("ctx-menu");
    await expect(menu.getByRole("menuitem", { name: "Restore", exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Restore and select" })).toBeVisible();
    await menu.getByTestId("ctx-restore").click();
    await expect(removed).toHaveCount(1);
    await page.getByTestId("pj-tl").screenshot({ path: process.env.TIMELINE_CUTS_SHOT ?? path.join(E2E_DATA_DIR, "timeline-cuts.png") });
  });

  await context.close();
});

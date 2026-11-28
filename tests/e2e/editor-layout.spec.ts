import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openStep, prepareEpisode } from "../support/project-page.js";

// The episode step is an editor: the player and the inspector on top, the timeline docked full width under them, and the
// preview and the timeline are on screen together in the usual desktop windows, with the page not scrolling.
// E2E_SHOTS_DIR, when set, receives a screenshot per window size.
const SID = "editor-layout-fixture-0001";
const HOST = "p1-ala";
const DURATION_SEC = 60;
const SPEECH = { ala: [[2, 12], [24, 34], [46, 54]], bob: [[12, 24], [34, 46]] } as const;
const SIZES = [
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
] as const;

let browser: Browser;
let scratch = "";

const dropFixtures = async (): Promise<void> => {
  await rm(path.join(E2E_DATA_DIR, "session", SID), { recursive: true, force: true });
  await rm(path.join(E2E_DATA_DIR, "post", SID), { recursive: true, force: true });
};

function tone(file: string, hz: number, windows: readonly (readonly [number, number])[]): void {
  const enable = windows.map(([s, e]) => `between(t,${s},${e})`).join("+");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=48000:duration=${DURATION_SEC}`, "-af", `volume=0:enable='1-(${enable})'`, file]);
}

test.beforeAll(async () => {
  browser = process.env.E2E_CDP_URL ? await chromium.connectOverCDP(process.env.E2E_CDP_URL) : await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined });
  await dropFixtures();
  scratch = await mkdtemp(path.join(tmpdir(), "syncrecord-editor-layout-"));
  const ala = path.join(scratch, "ala.wav");
  const bob = path.join(scratch, "bob.wav");
  tone(ala, 440, SPEECH.ala);
  tone(bob, 660, SPEECH.bob);
  await makeSyntheticSession({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    durationSec: DURATION_SEC,
    participants: [
      { name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioFile: ala, screens: [{ startMs: 6000, durationSec: 8 }, { startMs: 36_000, durationSec: 6 }] },
      { name: "Bob Builder", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: bob },
    ],
    eventsMs: [4000, 14_000, 26_000, 40_000],
    cameraSize: "640x360",
  });
});

test.afterAll(async () => {
  await browser?.close();
  await dropFixtures();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function box(page: Page, testId: string): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await page.getByTestId(testId).first().boundingBox();
  if (!found) throw new Error(`${testId} is not on screen`);
  return found;
}

test("the preview and the timeline are on screen together, the timeline docked under them across the window", async () => {
  test.setTimeout(240_000);
  const baseURL = test.info().project.use.baseURL ?? "";
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(30_000);
  const token = issueToken(E2E_SECRET, { sid: SID, role: "participant", pid: HOST, host: true, exp: Date.now() + 3_600_000 });
  await context.addInitScript(
    ([sid, credentials]) => {
      try {
        localStorage.setItem(`syncrecord.session.${sid}`, JSON.stringify(credentials));
        localStorage.setItem("syncrecord.lang", "en");
      } catch {
        // an opaque origin (about:blank) has no storage
      }
    },
    [SID, { participantId: HOST, participantToken: token, name: "Ala", host: true }] as const,
  );
  const page = await context.newPage();
  try {
    await page.goto(`/project/${SID}`);
    await page.getByTestId("pj-create").click();
    await prepareEpisode(page);
    await openStep(page, "episode");
    await expect(page.getByTestId("pj-tl")).toBeVisible();
    await expect(page.getByTestId("pj-lay-canvas")).toBeVisible();

    for (const size of SIZES) {
      await test.step(`${size.width} x ${size.height}`, async () => {
        await page.setViewportSize(size);
        await expect(page.getByTestId("pj-tl-lanes")).toBeVisible();
        await page.waitForTimeout(300);
        const shots = process.env.E2E_SHOTS_DIR;
        if (shots) {
          await mkdir(shots, { recursive: true });
          await page.screenshot({ path: path.join(shots, `editor-${size.width}x${size.height}.png`) });
        }
        await expect.poll(async () => (await box(page, "pj-lay-canvas")).width).toBeGreaterThan(150);
        const preview = await box(page, "pj-lay-canvas");
        const lanes = await box(page, "pj-tl-lanes");
        const dock = await box(page, "pj-tl-section");
        const picture = (await page.locator('[data-lane="picture"]').first().boundingBox()) ?? preview;
        expect(dock.y + dock.height).toBeLessThanOrEqual(size.height + 1);
        const inspector = await box(page, "pj-inspector");
        // both inside the window at once, with no scrolling of the page
        expect(preview.y).toBeGreaterThanOrEqual(0);
        expect(preview.y + preview.height).toBeLessThanOrEqual(size.height);
        expect(lanes.y).toBeLessThan(size.height);
        expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(1);
        // the timeline is under the preview and the inspector and spans the window; the inspector is beside the preview
        expect(dock.y).toBeGreaterThanOrEqual(preview.y + preview.height - 1);
        expect(dock.width).toBeGreaterThan(size.width * 0.9);
        expect(inspector.x).toBeGreaterThanOrEqual(preview.x + preview.width - 1);
        expect(inspector.y + inspector.height).toBeLessThanOrEqual(dock.y + 1);
        // the program lane of the timeline is inside the dock, not cut off by it
        expect(picture.y + picture.height).toBeLessThanOrEqual(dock.y + dock.height + 1);
      });
    }

    await test.step("a window too low for the editor keeps the plain flow, with the timeline across the whole width", async () => {
      await page.setViewportSize({ width: 1280, height: 600 });
      await page.waitForTimeout(300);
      const dock = await box(page, "pj-tl-section");
      expect(dock.width).toBeGreaterThan(1280 * 0.8);
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(600);
    });

    await test.step("another step is an ordinary page again", async () => {
      await openStep(page, "shorts");
      await expect(page.getByTestId("pj-tl-section")).toBeHidden();
      await openStep(page, "episode");
      await expect(page.getByTestId("pj-tl-section")).toBeVisible();
    });
  } finally {
    await context.close();
  }
});

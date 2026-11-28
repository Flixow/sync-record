import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openStep, prepareEpisode } from "../support/project-page.js";

// The transcript column of the episode step follows the playhead (play, seek), scrolls freely under the user's hand,
// stops following when "Follow playback" is off, and a click on a line moves the playhead there.
// The stand-in speech engine answers a Polish request with a long talk: ten words every 3.5 s, a pause of 3 s between bursts.
// E2E_SHOTS_DIR, when set, receives screenshots.
const SID = "transcript-follow-fixture-0001";
const HOST = "p1-ala";
const DURATION_SEC = 120;
/** Where the recording has speech, in seconds: the engine is asked for the words of each stretch. */
const SPEECH = [[2, 30], [34, 60], [64, 90], [94, 118]] as const;

let browser: Browser;
let scratch = "";

const dropFixtures = async (): Promise<void> => {
  await rm(path.join(E2E_DATA_DIR, "session", SID), { recursive: true, force: true });
  await rm(path.join(E2E_DATA_DIR, "post", SID), { recursive: true, force: true });
};

test.beforeAll(async () => {
  browser = process.env.E2E_CDP_URL ? await chromium.connectOverCDP(process.env.E2E_CDP_URL) : await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined });
  await dropFixtures();
  scratch = await mkdtemp(path.join(tmpdir(), "syncrecord-transcript-follow-"));
  const ala = path.join(scratch, "ala.wav");
  const enable = SPEECH.map(([s, e]) => `between(t,${s},${e})`).join("+");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${DURATION_SEC}`, "-af", `volume=0:enable='1-(${enable})'`, ala]);
  await makeSyntheticSession({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    durationSec: DURATION_SEC,
    participants: [{ name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: ala }],
    eventsMs: [4000, 40_000, 80_000],
  });
});

test.afterAll(async () => {
  await browser?.close();
  await dropFixtures();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

const audioMs = (page: Page): Promise<number> => page.getByTestId("pj-player").evaluate((audio: HTMLAudioElement) => audio.currentTime * 1000);
const seekTo = (page: Page, ms: number): Promise<void> => page.getByTestId("pj-tl-scrub").evaluate((scrub: HTMLInputElement, at: number) => {
  scrub.value = String(at);
  scrub.dispatchEvent(new Event("input", { bubbles: true }));
}, ms);

/** Whether the element is inside the visible part of the column (below its sticky head). */
async function visibleInColumn(column: Locator, target: Locator): Promise<boolean> {
  const c = await column.boundingBox();
  const head = await column.locator(".tr-head").boundingBox();
  const t = await target.boundingBox();
  if (!c || !t || !head) return false;
  return t.y >= head.y + head.height - 1 && t.y + t.height <= c.y + c.height + 1;
}

test("the transcript column follows the playhead, scrolls freely and a click on a line seeks", async () => {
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
    await prepareEpisode(page, { lang: "pl" });
    await openStep(page, "episode");
    await expect(page.getByTestId("pj-tl")).toBeVisible();
    await expect(page.getByTestId("pj-transcript")).toBeVisible();

    const column = page.getByTestId("pj-tr-column");
    const follow = page.getByTestId("pj-tl-follow");
    const now = column.locator(".w.now");
    const scrollTop = (): Promise<number> => column.evaluate((el) => el.scrollTop);
    const shot = async (name: string): Promise<void> => {
      if (process.env.E2E_SHOTS_DIR) {
        await mkdir(process.env.E2E_SHOTS_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.E2E_SHOTS_DIR, `${name}.png`) });
      }
    };

    await test.step("the column is a scroll container of its own, longer than its window", async () => {
      const sizes = await column.evaluate((el) => ({ client: el.clientHeight, scroll: el.scrollHeight, overflow: getComputedStyle(el).overflowY }));
      expect(sizes.overflow).toBe("auto");
      expect(sizes.scroll).toBeGreaterThan(sizes.client * 2);
      expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(1);
      await shot("start");
    });

    await test.step("a seek takes the column to the line of the playhead and marks it", async () => {
      await seekTo(page, 90_000);
      await expect.poll(scrollTop).toBeGreaterThan(200);
      await expect(page.locator(".turn.now")).toHaveCount(1);
      await expect.poll(() => visibleInColumn(column, page.locator(".turn.now"))).toBe(true);
      await shot("seeked");
    });

    await test.step("playing keeps the marked word in view", async () => {
      await page.getByTestId("pj-player").evaluate((audio: HTMLAudioElement) => audio.play());
      const before = await scrollTop();
      await seekTo(page, 20_000);
      await expect.poll(() => audioMs(page)).toBeGreaterThan(20_500);
      await expect(now).toHaveCount(1);
      await expect.poll(() => visibleInColumn(column, now)).toBe(true);
      expect(await scrollTop()).toBeLessThan(before);
      await page.getByTestId("pj-player").evaluate((audio: HTMLAudioElement) => audio.pause());
    });

    await test.step("the user's scrolling is never fought, while playing too", async () => {
      await page.getByTestId("pj-player").evaluate((audio: HTMLAudioElement) => audio.play());
      await column.hover();
      await page.mouse.wheel(0, 1500);
      // wheel scrolling is animated: wait for it to come to rest
      await expect.poll(scrollTop).toBeGreaterThan(1000);
      await page.waitForTimeout(600);
      const moved = await scrollTop();
      await page.waitForTimeout(1500);
      expect(Math.abs((await scrollTop()) - moved)).toBeLessThan(3);
      await page.getByTestId("pj-player").evaluate((audio: HTMLAudioElement) => audio.pause());
    });

    await test.step("a click on a line moves the playhead there", async () => {
      const turn = column.locator(".turn").nth(5);
      await turn.scrollIntoViewIfNeeded();
      // the heading reads "Ala · 00:23": where the line starts, to the second
      const label = (await turn.locator(".turn-head").innerText()).match(/(\d+):(\d+)\s*$/);
      expect(label).not.toBeNull();
      const lineStart = (Number(label?.[1]) * 60 + Number(label?.[2])) * 1000;
      await seekTo(page, 0);
      await turn.locator(".turn-head").click();
      await expect.poll(async () => Math.abs((await audioMs(page)) - lineStart)).toBeLessThan(1000);
      await expect(page.locator(".turn.now .turn-head")).toHaveText(await turn.locator(".turn-head").innerText());
      // a word takes the playhead to that word, which is later than the start of the line
      await seekTo(page, 0);
      await turn.locator(".w").nth(6).click();
      await expect.poll(async () => (await audioMs(page)) - lineStart).toBeGreaterThan(1500);
      // the margin of the line itself, not a word or the heading, takes the playhead to the start of the line
      await turn.click({ position: { x: 1, y: 30 } });
      await expect.poll(async () => Math.abs((await audioMs(page)) - lineStart)).toBeLessThan(1000);
    });

    await test.step("with Follow playback off the column stays where the user left it", async () => {
      await follow.uncheck();
      await column.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.waitForTimeout(300);
      await seekTo(page, 100_000);
      await page.waitForTimeout(500);
      expect(await scrollTop()).toBeLessThan(3);
      await page.getByTestId("pj-player").evaluate((audio: HTMLAudioElement) => audio.play());
      await page.waitForTimeout(1500);
      await page.getByTestId("pj-player").evaluate((audio: HTMLAudioElement) => audio.pause());
      expect(await scrollTop()).toBeLessThan(3);
      await follow.check();
      await expect.poll(scrollTop).toBeGreaterThan(200);
      await expect.poll(() => visibleInColumn(column, page.locator(".turn.now"))).toBe(true);
    });
  } finally {
    await context.close();
  }
});

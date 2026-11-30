import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openStep, prepareRecordings } from "../support/project-page.js";

// Bob joins 8 s after the first recording began and records 12 s later: the track table and the episode timeline say so in words.
// A project in which everybody records from the start shows no such statement.
const LATE = "late-start-fixture-0001";
const PLAIN = "late-start-fixture-0002";
const ALA = "p1-ala";
const BOB = "p2-bob";

let browser: Browser;

const dropFixtures = async (): Promise<void> => {
  for (const sid of [LATE, PLAIN]) {
    await rm(path.join(E2E_DATA_DIR, "session", sid), { recursive: true, force: true });
    await rm(path.join(E2E_DATA_DIR, "post", sid), { recursive: true, force: true });
  }
};

/** Where a screenshot goes: `E2E_SHOTS_DIR` when set (to keep them for a report), else the output of the test. */
const shotPath = (name: string): string => (process.env.E2E_SHOTS_DIR ? path.join(process.env.E2E_SHOTS_DIR, name) : test.info().outputPath(name));

test.beforeAll(async () => {
  browser = process.env.E2E_CDP_URL ? await chromium.connectOverCDP(process.env.E2E_CDP_URL) : await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined });
  await dropFixtures();
  await makeSyntheticSession({
    sessionId: LATE,
    storageDir: E2E_DATA_DIR,
    durationSec: 80,
    participants: [
      { name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false },
      { name: "Bob", startOffsetMs: 20_000, joinedAfterMs: 8000, audioPpm: 0, clientClockPpm: 0, camera: true },
    ],
    eventsMs: [30_000, 50_000, 70_000],
    cameraSize: "320x180",
  });
  await makeSyntheticSession({
    sessionId: PLAIN,
    storageDir: E2E_DATA_DIR,
    durationSec: 30,
    participants: [
      { name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false },
      { name: "Bob", startOffsetMs: 1500, audioPpm: 0, clientClockPpm: 0, camera: false },
    ],
    eventsMs: [10_000, 20_000],
  });
});

test.afterAll(async () => {
  await browser?.close();
  await dropFixtures();
});

async function open(sid: string, lang: "en" | "pl", width = 1400): Promise<Page> {
  const baseURL = test.info().project.use.baseURL ?? "";
  const context = await browser.newContext({ baseURL, viewport: { width, height: 1100 } });
  context.setDefaultTimeout(30_000);
  const token = issueToken(E2E_SECRET, { sid, role: "participant", pid: ALA, host: true, exp: Date.now() + 3_600_000 });
  await context.addInitScript(
    ([id, credentials, language]) => {
      try {
        localStorage.setItem(`syncrecord.session.${id}`, JSON.stringify(credentials));
        localStorage.setItem("syncrecord.lang", language as string);
      } catch {
        // an opaque origin has no storage
      }
    },
    [sid, { participantId: ALA, participantToken: token, name: "Ala", host: true }, lang] as const,
  );
  const page = await context.newPage();
  await page.goto(`/project/${sid}`);
  // the first visit creates the project, later ones find it
  const create = page.getByTestId("pj-create");
  await page.locator('[data-testid="pj-create"]:visible, [data-testid="pj-step-prepare"]:visible').first().waitFor();
  if (await create.isVisible()) await create.click();
  return page;
}

test("a guest who joined late says so in the track table and on the timeline; a project without a late start says nothing", async () => {
  test.setTimeout(240_000);
  const page = await open(LATE, "en");
  await prepareRecordings(page);

  await test.step("the track table", async () => {
    await openStep(page, "details");
    await expect(page.getByTestId(`pj-start-note-${BOB}`)).toHaveText("Joined 00:08 after the first recording began; recording started 00:12 after joining.");
    await expect(page.getByTestId(`pj-start-note-${ALA}`)).toHaveCount(0);
    await expect(page.locator('[data-testid^="pj-start-note-"]')).toHaveCount(1);
  });

  await test.step("the timeline, once for the participant, quiet and out of the pointer's way", async () => {
    await openStep(page, "episode");
    await expect(page.getByTestId("pj-tl")).toBeVisible();
    const camera = page.getByTestId(`pj-tl-lead-${BOB}-camera`);
    const sound = page.getByTestId(`pj-tl-lead-${BOB}-audio`);
    await expect(sound).toHaveCount(1);
    await expect(sound).toHaveAttribute("data-fit", "yes");
    await expect(sound).toHaveCSS("pointer-events", "none");
    await expect(sound).not.toHaveAttribute("aria-hidden", "true");
    await expect(camera).toHaveAttribute("aria-hidden", "true");
    await expect(page.locator(`[data-testid^="pj-tl-lead-${ALA}"]`)).toHaveCount(0);
  });

  await test.step("in a narrow window the lead is too small for the sentence: it is not shown, and is still there for a screen reader", async () => {
    const narrow = await open(LATE, "en", 560);
    await openStep(narrow, "episode");
    const sound = narrow.getByTestId(`pj-tl-lead-${BOB}-audio`);
    await expect(sound).toHaveAttribute("data-fit", "no");
    await expect(sound).toHaveCSS("opacity", "0");
    await narrow.context().close();
  });

  await test.step("the words in Polish, with screenshots", async () => {
    const pl = await open(LATE, "pl");
    await openStep(pl, "details");
    await expect(pl.getByTestId(`pj-start-note-${BOB}`)).toContainText("Dołączenie do sesji 00:08 po starcie pierwszego nagrania");
    await pl.getByTestId("pj-sources").screenshot({ path: shotPath("track-table-pl.png") });
    await openStep(pl, "episode");
    await expect(pl.getByTestId(`pj-tl-lead-${BOB}-audio`)).toHaveAttribute("data-fit", "yes");
    await pl.getByTestId("pj-tl").screenshot({ path: shotPath("timeline-pl.png") });
    await pl.context().close();
  });

  await test.step("a project where everybody recorded from the start", async () => {
    const plain = await open(PLAIN, "en");
    await openStep(plain, "details");
    await expect(plain.getByTestId("pj-sources")).toBeVisible();
    await expect(plain.locator('[data-testid^="pj-start-note-"], [data-testid^="pj-segment-note-"]')).toHaveCount(0);
    await plain.context().close();
  });
  await page.context().close();
});

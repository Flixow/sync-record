import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openStep, prepareEpisode, type Step } from "../support/project-page.js";

// One shell for all five steps of the project page: the header and the step bar stay exactly where they are when the step changes, every step
// uses the width of the window, and the page never scrolls sideways. The Shorts step also shows what happens after the click on
// "Suggest shorts": progress, an error with a retry, an empty result and the proposals (a recorded server run, no model).
// E2E_SHOTS_DIR, when set, receives a screenshot per step and per Shorts state at 1440 x 900.
const SID = "editor-shell-fixture-0001";
const HOST = "p1-ala";
const DURATION_SEC = 60;
const SPEECH = { ala: [[2, 12], [24, 34], [46, 54]], bob: [[12, 24], [34, 46]] } as const;
const STEPS: Step[] = ["prepare", "episode", "shorts", "cover", "details"];
const SHELL_SIZES = [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
] as const;
const NO_SIDEWAYS_SIZES = [
  { width: 390, height: 844 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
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
  scratch = await mkdtemp(path.join(tmpdir(), "syncrecord-editor-shell-"));
  const ala = path.join(scratch, "ala.wav");
  const bob = path.join(scratch, "bob.wav");
  tone(ala, 440, SPEECH.ala);
  tone(bob, 660, SPEECH.bob);
  await makeSyntheticSession({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    durationSec: DURATION_SEC,
    participants: [
      { name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioFile: ala, screens: [{ startMs: 6000, durationSec: 8 }] },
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

async function openPage(size: { width: number; height: number }): Promise<{ context: BrowserContext; page: Page }> {
  const baseURL = test.info().project.use.baseURL ?? "";
  const context = await browser.newContext({ baseURL, viewport: size });
  context.setDefaultTimeout(30_000);
  const token = issueToken(E2E_SECRET, { sid: SID, role: "participant", pid: HOST, host: true, exp: Date.now() + 3_600_000 });
  await context.addInitScript(
    ([sid, credentials]) => {
      try {
        localStorage.setItem(`syncrecord.session.${sid}`, JSON.stringify(credentials));
        localStorage.setItem("syncrecord.lang", "pl");
      } catch {
        // an opaque origin (about:blank) has no storage
      }
    },
    [SID, { participantId: HOST, participantToken: token, name: "Ala", host: true }] as const,
  );
  return { context, page: await context.newPage() };
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Chrome {
  topbar: Box;
  steps: Box;
  tab: Box;
  fonts: string[];
}

/** Position, size and typography of the header (topbar) and of the step bar. */
async function chrome(page: Page): Promise<Chrome> {
  return page.evaluate(() => {
    const rect = (selector: string): Box => {
      const found = document.querySelector(selector);
      if (!found) throw new Error(`${selector} is not on the page`);
      const r = found.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const font = (selector: string): string => {
      const style = getComputedStyle(document.querySelector(selector) as Element);
      return `${style.fontFamily}|${style.fontSize}|${style.fontWeight}|${style.lineHeight}`;
    };
    return { topbar: rect(".topbar"), steps: rect(".ws-steps"), tab: rect(".ws-tab[aria-selected=true]"), fonts: [font(".topbar"), font(".ws-tab"), font(".ws-tab-label")] };
  });
}

test("the header and the step bar do not move by a pixel between the five steps", async () => {
  test.setTimeout(300_000);
  const { context, page } = await openPage({ width: 1440, height: 900 });
  try {
    await page.goto(`/project/${SID}`);
    await page.getByTestId("pj-create").click();
    await prepareEpisode(page, { lang: "en" });
    // Once the transcript is there the page queues the cover frames by itself; while that job runs, the jobs chip in the step bar carries
    // its progress and takes room from the tabs, which made the tab widths depend on the moment of the measurement. The shell is measured
    // with the frames done and the server idle, so the chip has the same text on every step.
    await expect(page.locator(".thumb-pick").first()).toBeAttached({ timeout: 120_000 });
    await expect(page.getByTestId("pj-jobs-chip").locator(".sp-spin")).toBeHidden({ timeout: 120_000 });
    for (const size of SHELL_SIZES) {
      await test.step(`${size.width} x ${size.height}`, async () => {
        await page.setViewportSize(size);
        const seen = new Map<Step, Chrome>();
        for (const step of STEPS) {
          await openStep(page, step);
          await page.waitForTimeout(200);
          const found = await chrome(page);
          seen.set(step, found);
          // the page itself does not scroll: the shell is the window
          expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight), step).toBeLessThanOrEqual(1);
          expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), step).toBeLessThanOrEqual(0);
        }
        const first = seen.get("prepare");
        for (const step of STEPS) {
          const found = seen.get(step);
          expect(found?.topbar, `${step}: topbar`).toEqual(first?.topbar);
          expect(found?.steps, `${step}: step bar`).toEqual(first?.steps);
          // the selected tab sits in a different place, but has the same size, and every text is set in the same type
          expect(found?.tab.width, `${step}: tab width`).toBeCloseTo(first?.tab.width ?? 0, 0);
          expect(found?.tab.height, `${step}: tab height`).toBe(first?.tab.height);
          expect(found?.fonts, `${step}: typography`).toEqual(first?.fonts);
        }
      });
    }
  } finally {
    await context.close();
  }
});

test("every step uses the width of the window and no size makes the page scroll sideways", async () => {
  test.setTimeout(300_000);
  const { context, page } = await openPage({ width: 1440, height: 900 });
  try {
    await page.goto(`/project/${SID}`);
    for (const size of NO_SIDEWAYS_SIZES) {
      await page.setViewportSize(size);
      for (const step of STEPS) {
        await openStep(page, step);
        await page.waitForTimeout(100);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${step} at ${size.width}`).toBeLessThanOrEqual(0);
        if (size.width >= 1000) {
          // the step's panel is not a narrow column in the middle of the window: the content area spans the window
          const area = await page.locator(".ws").first().boundingBox();
          expect(area?.width ?? 0, `${step} at ${size.width}`).toBeGreaterThan(size.width - 40);
        }
      }
    }
  } finally {
    await context.close();
  }
});

/** What the page's server run answers: a recorded run, no model. */
function run(status: "running" | "done" | "failed", rest: Record<string, unknown> = {}): { run: Record<string, unknown> } {
  return { run: { id: `shell-${status}`, status, stage: status === "running" ? "model" : null, params: { llm: false, count: 4 }, startedAtMs: 1, endedAtMs: status === "running" ? null : 2, error: null, detail: null, result: null, ...rest } };
}
const result = (suggestions: unknown[]): Record<string, unknown> => ({ suggestions, source: "rule", llmUsed: false, llmAvailable: false, llmAsked: false, llmFailure: null });
/** What the server's proposals answer: a recorded list by the rules; `stamp` is a new list when it changes. */
// What the server answers: the rules' list (empty here) and, once a run ended with proposals, the model's list beside it
const proposals = (list: unknown[], stamp: number): Record<string, unknown> => ({
  status: "ready",
  rules: { proposals: [], runId: null, createdAtMs: stamp },
  modelList: list.length === 0 ? null : { proposals: list, runId: "shell-done-2", createdAtMs: stamp, staleness: { edited: false, transcriptChanged: false, outdated: [] } },
  model: { available: false, local: false, model: null, estimate: null, replaces: null },
});
const proposal = (id: string, title: string): Record<string, unknown> => ({ id, s: 2000, e: 12_000, score: 7, reasons: ["pause"], title, speakers: [] });

test("Suggest shorts never stays silent: progress, an error with a retry, an empty result and the proposals", async () => {
  test.setTimeout(300_000);
  const { context, page } = await openPage({ width: 1440, height: 900 });
  const shots = process.env.E2E_SHOTS_DIR;
  const shoot = async (name: string): Promise<void> => {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, `shorts-${name}.png`) });
  };
  let current: { status: number; body: unknown } = { status: 200, body: { run: null } };
  let posts = 0;
  let stored = proposals([], 1);
  try {
    await page.route("**/project/clips/proposals", (route) => route.fulfill({ json: stored }));
    await page.route("**/project/clips/suggest", (route) => {
      if (route.request().method() === "POST") posts += 1;
      return route.fulfill({ status: current.status, json: current.body });
    });
    await page.goto(`/project/${SID}`);
    await openStep(page, "shorts");
    const button = page.getByTestId("pj-cl-suggest");
    await expect(button).toBeEnabled();

    await test.step("a run that is still going shows progress, survives a refresh, and a second click starts nothing", async () => {
      current = { status: 202, body: run("running") };
      await button.click();
      await expect(page.getByTestId("pj-cl-searching")).toBeVisible();
      await expect(page.getByTestId("pj-cl-searching")).toHaveAttribute("data-stage", "model");
      await expect(button).toBeDisabled();
      await shoot("progress");
      const before = posts;
      await page.reload();
      await openStep(page, "shorts");
      current = { status: 200, body: run("running") };
      await expect(page.getByTestId("pj-cl-searching")).toBeVisible();
      await expect(button).toBeDisabled();
      expect(posts).toBe(before);
    });

    await test.step("a failed run says why and offers the retry; only the click asks again", async () => {
      current = { status: 200, body: run("failed", { error: "transcript_missing" }) };
      await expect(page.getByTestId("pj-cl-run-error")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId("pj-cl-run-error")).toHaveAttribute("data-reason", "transcript_missing");
      await expect(page.getByTestId("pj-cl-run-error")).toContainText("transkrypcji");
      await shoot("error");
      const before = posts;
      await page.waitForTimeout(1500);
      expect(posts).toBe(before);
      current = { status: 202, body: run("failed", { error: "server_error", detail: "boom" }) };
      await page.getByTestId("pj-cl-retry").click();
      await expect(page.getByTestId("pj-cl-run-error")).toHaveAttribute("data-reason", "server_error");
      expect(posts).toBe(before + 1);
    });

    await test.step("a finished run that found nothing says so", async () => {
      current = { status: 202, body: run("done", { result: result([]) }) };
      stored = proposals([], 2);
      await button.click();
      await expect(page.getByTestId("pj-cl-none")).toBeVisible();
      await expect(page.getByTestId("pj-cl-card")).toHaveCount(0);
      await shoot("empty");
    });

    await test.step("a finished run shows the proposals, and a reload shows the stored result without a new request", async () => {
      current = { status: 202, body: run("done", { id: "shell-done-2", result: result([proposal("clip-a", "First moment"), proposal("clip-b", "Second moment"), proposal("clip-c", "Third moment")]) }) };
      stored = proposals([proposal("clip-a", "First moment"), proposal("clip-b", "Second moment"), proposal("clip-c", "Third moment")], 3);
      await button.click();
      await expect(page.getByTestId("pj-cl-card")).toHaveCount(3);
      await shoot("proposals");
      const before = posts;
      current = { status: 200, body: current.body };
      await page.reload();
      await openStep(page, "shorts");
      await expect(page.getByTestId("pj-cl-card")).toHaveCount(3);
      expect(posts).toBe(before);
    });
  } finally {
    await context.close();
  }
});

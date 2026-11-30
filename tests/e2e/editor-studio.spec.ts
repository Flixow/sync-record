import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { openFold, openStep, prepareRecordings } from "../support/project-page.js";
import { addStudioTracks } from "../support/studio-session.js";
import { makeSyntheticSession } from "../support/synthetic.js";

// The studio as a scene of the episode (ADR 0001, D18) on a prepared session of two people recorded with the studio: it opens with the studio look,
// a fragment is switched to the plain camera and back, a person whose studio started late is shown from the camera for that stretch with a
// notice in words, and the export of the studio look is as long as the export of the plain look.
const SID = "editor-studio-0001";
const HOST = "p1-ala";
const DURATION_SEC = 30;
/** [start, end) seconds of each speaker's tone: the scenes follow them. */
const SPEECH = { ala: [[2, 8], [14, 20]], bob: [[8, 14], [20, 26]] } as const;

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
  scratch = await mkdtemp(path.join(tmpdir(), "syncrecord-editor-studio-"));
  const ala = path.join(scratch, "ala.wav");
  const bob = path.join(scratch, "bob.wav");
  tone(ala, 440, SPEECH.ala);
  tone(bob, 660, SPEECH.bob);
  await makeSyntheticSession({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    durationSec: DURATION_SEC,
    participants: [
      { name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioFile: ala },
      { name: "Bob", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioFile: bob },
    ],
    eventsMs: [4000, 10_000, 16_000, 22_000],
    cameraSize: "640x360",
  });
  // Ala's studio drops out for 6 s and returns (a fallback step to off and back); Bob's studio starts 11 s late
  await addStudioTracks({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    studio: "loft",
    people: [
      { person: 0, segments: [{ afterMs: 0, durationSec: 6, seat: 0 }, { afterMs: 12_000, durationSec: 17.5, seat: 0 }] },
      { person: 1, segments: [{ afterMs: 11_000, durationSec: 18, seat: 2 }] },
    ],
  });
});

test.afterAll(async () => {
  await browser?.close();
  await dropFixtures();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

const sceneRows = (page: Page) => page.locator('[data-testid="pj-lay-scene"]');
const saved = (page: Page) => expect(page.getByTestId("pj-lay-save")).toHaveAttribute("data-status", "saved");
const probeSeconds = (file: string): number => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).toString().trim());
/** The preview shows the picture of this instant; the studio look says which one is on screen, the studio recording or the camera. */
const seek = (page: Page, ms: number): Promise<void> =>
  page.evaluate(async (at) => {
    const hook: { seekMs(ms: number): Promise<void> } = Reflect.get(window, "__syncPreview");
    await hook.seekMs(at);
  }, ms);

test("the studio as a scene of the episode: studio look, a fragment back to plain tiles and again, a gap in words, and an export as long as the plain one", async () => {
  test.setTimeout(420_000);
  const baseURL = test.info().project.use.baseURL ?? "";
  const context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 1000 } });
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
  page.on("dialog", (dialog) => void dialog.accept());
  const canvas = page.getByTestId("pj-lay-canvas");
  const look = page.getByTestId("pj-lay-look");

  await test.step("the recordings are prepared and the episode opens with the studio look", async () => {
    await page.goto(`/project/${SID}?hooks=1`);
    await page.getByTestId("pj-create").click();
    await prepareRecordings(page);
    await openStep(page, "episode");
    await openFold(page, "pj-lay-section");
    await expect(page.getByTestId("pj-layout")).toBeVisible();
    await expect.poll(() => sceneRows(page).count()).toBeGreaterThanOrEqual(3);
    await expect(page.getByTestId("pj-lay-look-studio")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("pj-lay-look-plain")).toHaveAttribute("aria-pressed", "false");
    for (const row of await sceneRows(page).all()) await expect(row).toHaveAttribute("data-look", "studio");
    await expect(canvas).toHaveAttribute("data-look", "studio");
    // both people have a studio picture to show; the plain camera pictures stay in the page as well
    await expect(look).toHaveCount(2);
  });

  await test.step("where the studio recording is missing, the camera stands in and the fragment says so", async () => {
    const first = sceneRows(page).nth(0);
    await expect(first.getByTestId("pj-lay-look-note")).toContainText("Ala");
    await expect(page.getByTestId("pj-lay-scene-look").nth(0)).toHaveValue("studio");
    const second = sceneRows(page).nth(1);
    await expect(second.getByTestId("pj-lay-look-note")).toContainText("Bob");
    // Ala's studio covers the third scene completely
    await expect(sceneRows(page).nth(2).getByTestId("pj-lay-look-note")).toHaveCount(0);

    // in the preview: Ala is shown from the studio at 3 s and from the camera in the gap at 7 s
    await seek(page, 3000);
    await expect(page.locator('[data-testid="pj-lay-look"]:not([hidden])')).toHaveAttribute("data-via", "studio");
    await seek(page, 7000);
    await expect(page.locator('[data-testid="pj-lay-look"]:not([hidden])')).toHaveAttribute("data-via", "camera");
  });

  await test.step("a fragment is switched to the plain camera, and back, with undo", async () => {
    const start = Number(await sceneRows(page).nth(2).getAttribute("data-start"));
    await page.getByTestId("pj-lay-scene-look").nth(2).selectOption("plain");
    await expect(sceneRows(page).nth(2)).toHaveAttribute("data-look", "plain");
    await expect(sceneRows(page).nth(1)).toHaveAttribute("data-look", "studio");
    await expect(page.locator('[data-testid="pj-tl-scene"][data-look="plain"]')).toHaveCount(1);
    await seek(page, start + 1000);
    await expect(canvas).toHaveAttribute("data-look", "plain");
    await expect(page.locator('[data-testid="pj-lay-look"]:not([hidden])')).toHaveCount(0);
    await expect(page.locator('[data-testid="pj-lay-video"]:not([hidden])')).toHaveCount(1);
    await saved(page);
    // the plain fragment needs no notice
    await expect(sceneRows(page).nth(2).getByTestId("pj-lay-look-note")).toHaveCount(0);
    await page.getByTestId("pj-lay-undo").click();
    await expect(sceneRows(page).nth(2)).toHaveAttribute("data-look", "studio");
    await expect(page.locator('[data-testid="pj-tl-scene"][data-look="plain"]')).toHaveCount(0);
    await saved(page);
  });

  const exportRow = (index: number) => page.getByTestId("pj-ex-row").nth(index);
  const download = async (index: number, name: string): Promise<string> => {
    const href = (await exportRow(index).getByTestId("pj-ex-download").getAttribute("href")) ?? "";
    const response = await context.request.get(href);
    expect(response.status()).toBe(200);
    const file = path.join(scratch, name);
    await writeFile(file, await response.body());
    return file;
  };

  await test.step("the whole episode goes to plain tiles, is exported, goes back to the studio and is exported", async () => {
    await page.getByTestId("pj-lay-look-plain").click();
    await expect(page.getByTestId("pj-lay-look-plain")).toHaveAttribute("aria-pressed", "true");
    for (const row of await sceneRows(page).all()) await expect(row).toHaveAttribute("data-look", "plain");
    await saved(page);
    await openFold(page, "pj-ex-section");
    await page.getByTestId("pj-ex-preset").selectOption("youtube-1080p30");
    await page.getByTestId("pj-ex-render").click();
    await expect(page.getByTestId("pj-ex-row")).toHaveCount(1, { timeout: 240_000 });
    const plain = await download(0, "plain.mp4");

    await page.getByTestId("pj-lay-look-studio").click();
    await expect(page.getByTestId("pj-lay-look-studio")).toHaveAttribute("aria-pressed", "true");
    await saved(page);
    await page.getByTestId("pj-ex-render").click();
    await expect(page.getByTestId("pj-ex-row")).toHaveCount(2, { timeout: 240_000 });
    const studio = await download(0, "studio.mp4");

    expect(Math.abs(probeSeconds(plain) - DURATION_SEC)).toBeLessThan(1);
    expect(Math.abs(probeSeconds(studio) - probeSeconds(plain))).toBeLessThan(0.2);
    // the studio files were used: the picture differs from the plain camera export
    expect((await readFile(studio)).equals(await readFile(plain))).toBe(false);
  });

  await context.close();
});

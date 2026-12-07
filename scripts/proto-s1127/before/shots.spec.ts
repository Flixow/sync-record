import path from "node:path";
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

// Screenshots of the current production call screen (Polish UI, 1440x900) for the before/after pair of the redesign prototype.
// Needs E2E_CDP_URL (a Chrome with fake media devices, started by run.sh) and S1127_OUT (where the PNGs go).
const out = process.env.S1127_OUT;
const cdp = process.env.E2E_CDP_URL;
if (!out || !cdp) throw new Error("S1127_OUT and E2E_CDP_URL must be set (see run.sh)");

let browser: Browser;
const contexts: BrowserContext[] = [];

test.beforeAll(async () => {
  browser = await chromium.connectOverCDP(cdp);
});

test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => undefined);
  await browser?.close();
});

async function seat(baseURL: string): Promise<Page> {
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await context.addInitScript(() => localStorage.setItem("syncrecord.lang", "pl"));
  contexts.push(context);
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.accept());
  return page;
}

async function prepareRecorder(page: Page): Promise<void> {
  const body = page.getByTestId("device-setup");
  const button = page.getByTestId("call-devices");
  await expect(button).toBeVisible();
  if (!(await body.isVisible())) await button.click();
  await expect(body).toBeVisible();
  const allow = page.getByTestId("allow-media");
  const mic = page.getByTestId("mic-select");
  await expect(allow.or(mic)).toBeVisible();
  await allow.click({ timeout: 2000 }).catch(() => undefined);
  await expect(mic).toBeVisible();
  await expect(page.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("device-setup")).toBeHidden();
}

async function joinCall(page: Page): Promise<void> {
  const leave = page.getByTestId("call-leave");
  const join = page.getByTestId("call-join");
  if (await page.getByTestId("device-setup").isVisible()) await page.keyboard.press("Escape");
  const deadline = Date.now() + 90_000;
  while (!(await leave.isVisible())) {
    if (Date.now() > deadline) throw new Error("the page did not join the call within 90 s");
    if ((await join.isVisible()) && (await join.isEnabled())) await join.click({ timeout: 2000 }).catch(() => undefined);
    await page.waitForTimeout(500);
  }
}

test("before screenshots of the call screen", async ({ baseURL }) => {
  const host = await seat(baseURL!);
  await host.goto("/");
  await host.getByTestId("host-name").fill("Hanna");
  await host.getByTestId("create-session").click();
  await expect(host.getByTestId("invite-link")).toHaveValue(/\/join\/[0-9a-f]{20}#/);
  const invite = (await host.getByTestId("invite-link").inputValue()).replace(/^https?:\/\/[^/]+/, baseURL!);

  // 3. the guest's pre-join screen
  const guest = await seat(baseURL!);
  await guest.goto(invite);
  await expect(guest.getByTestId("join-name")).toBeVisible();
  await guest.getByTestId("join-name").fill("Bartek");
  await guest.waitForTimeout(2500); // devices and the preview settle
  await guest.screenshot({ path: path.join(out, "before-lobby.png") });

  // 2. host alone in the call, no take: the stacked notices
  await prepareRecorder(host);
  await joinCall(host);
  await expect(host.getByTestId("stage")).toBeVisible();
  const notices = ["echo-note", "not-recording-chip", "speech-banner"];
  const seen = await host
    .getByTestId("speech-banner")
    .waitFor({ state: "visible", timeout: 25_000 })
    .then(() => true, () => false);
  await host.waitForTimeout(1000);
  const shown: string[] = [];
  for (const id of notices) if (await host.getByTestId(id).isVisible()) shown.push(id);
  console.log(`notices visible alone: ${shown.join(", ")} (speech banner appeared: ${seen}); alone text: ${(await host.getByText("Nikogo jeszcze nie ma").count()) > 0}`);
  await host.screenshot({ path: path.join(out, "before-notices.png") });

  // 1. host + guest in the call, then a take
  await guest.getByTestId("join-submit").click();
  await expect(guest.getByTestId("session-id")).toBeVisible();
  await prepareRecorder(guest);
  await joinCall(guest);
  const tiles = (page: Page) => page.locator('[data-testid^="call-tile-camera-"]');
  for (const page of [host, guest]) {
    await expect(tiles(page)).toHaveCount(2);
    await expect(tiles(page).first()).toHaveAttribute("data-video", "true");
  }
  await host.getByTestId("start-take").click();
  let recording = true;
  await expect(host.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 }).catch(() => {
    recording = false;
  });
  await host.waitForTimeout(4000); // the timer moves, tiles are live
  console.log(`take running with REC badge: ${recording}`);
  await host.screenshot({ path: path.join(out, "before-call.png") });
});

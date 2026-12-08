// Steps through the post-production page (src/web/views/project-view.ts) for the e2e tests.

import { expect, type Locator, type Page } from "@playwright/test";

export type Step = "prepare" | "episode" | "shorts" | "cover" | "details";

/** Opens one step of the page (its tab) and waits until its panel is the visible one. */
export async function openStep(page: Page, step: Step): Promise<void> {
  const tab = page.getByTestId(`pj-step-${step}`);
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId(`pj-panel-${step}`)).toBeVisible();
}

/** Opens a folded section (`<details data-testid=...>`) of the current step; stays open when it already is. */
export async function openFold(page: Page, testId: string): Promise<Locator> {
  const fold = page.getByTestId(testId);
  if ((await fold.getAttribute("open")) === null) await fold.locator("> summary").click();
  await expect(fold).toHaveAttribute("open", "");
  return fold;
}

/**
 * Waits until the server has no job left for the project. The video proxies are a stage of their own after the audio (S-1160): "conform done"
 * no longer means the pictures are there, and when they arrive the page builds the timeline and the layout again, which detaches whatever a
 * test holds. A test that goes on to the editor waits for the real condition first.
 */
export async function waitForServerIdle(page: Page, timeout = 120_000): Promise<void> {
  await expect(page.getByTestId("pj-jobs-chip").locator(".sp-spin")).toBeHidden({ timeout });
}

/** The first step in one go: the recordings are prepared and the transcript is written (the stand-in speech engine). */
export async function prepareEpisode(page: Page, options: { lang?: "auto" | "en" | "pl"; timeout?: number } = {}): Promise<void> {
  const timeout = options.timeout ?? 120_000;
  await openStep(page, "prepare");
  await page.getByTestId("pj-tr-lang").selectOption(options.lang ?? "en");
  await page.getByTestId("pj-prepare").click();
  await expect(page.getByTestId("pj-conform-status")).toHaveAttribute("data-status", "done", { timeout });
  await expect(page.getByTestId("pj-tr-status")).toHaveAttribute("data-status", "done", { timeout });
  await expect(page.getByTestId("pj-step-prepare")).toHaveAttribute("data-mark", "done");
  await waitForServerIdle(page, timeout);
}

/** Only the recordings, no transcript: the technical route of the Details step, for tests that need no words. */
export async function prepareRecordings(page: Page, options: { timeout?: number } = {}): Promise<void> {
  await openStep(page, "details");
  await page.getByTestId("pj-prepare-again").click();
  await expect(page.getByTestId("pj-conform-status")).toHaveAttribute("data-status", "done", { timeout: options.timeout ?? 120_000 });
  await waitForServerIdle(page, options.timeout);
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, expect, test } from "@playwright/test";
import { RoomHarness, joinCall, launchE2EBrowser, launchNormalLevelBrowser, openMoreMenu, prepareRecorder, removeE2EData, stopTake } from "../support/room-e2e.js";

// "Nothing is being recorded" (ADR 0001, D5): a host who sits ready with no take is told, in a steady chip and, once they have spoken for
// a while, in the amber state of the status island with the start button, which takes the chip's place (S-1127: the two never stack);
// ending the session without a take asks first. A guest sees none of it. The host's microphone is a steady speech-level tone, and the
// rule is shortened for the test (the real one is a minute of speech).

let browser: Browser;
let speechBrowser: Browser;
let rooms: RoomHarness;
let mediaDir: string;

test.setTimeout(240_000);

/**
 * The speech rule of the page for this test: 12 s of speech instead of a minute, and "ready for 1 s" instead of 30 s before the leave
 * warning. The chip is only up until the amber state replaces it, so the speech must last longer than joining the call takes under load.
 */
const shortRule = (): void => localStorage.setItem("syncrecord.notRecordingRule", JSON.stringify({ speechSeconds: 12, windowSeconds: 20, readyAtLeastMs: 1000 }));

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
  mediaDir = await mkdtemp(path.join(tmpdir(), "e2e-speech-"));
  speechBrowser = await launchNormalLevelBrowser(mediaDir);
});

test.afterAll(async () => {
  await browser?.close();
  await speechBrowser?.close();
  await rm(mediaDir, { recursive: true, force: true });
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

test("a ready host with no take sees the chip, then the banner after speech; its button starts take 1; a guest sees none of it", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { browser: speechBrowser, init: [shortRule] });
  const host = hostSeat.page;
  const { page: guest } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  await prepareRecorder(host);
  await prepareRecorder(guest);
  await joinCall(host);

  // ---- the chip: steady, in words, names the button ----
  const chip = host.getByTestId("not-recording-chip");
  await expect(chip).toBeVisible();
  await expect(chip).toContainText("Nothing is being recorded");
  await expect(chip).toContainText("“Start take”");
  await expect(host.getByTestId("rec-badge")).toBeHidden();

  // ---- the speech: the banner comes up and says so ----
  const banner = host.getByTestId("speech-banner");
  await expect(banner).toBeVisible({ timeout: 60_000 });
  await expect(banner).toContainText("You are speaking, but nothing is being recorded");
  await expect(chip).toBeHidden(); // one state in the island at a time: the amber one replaces the chip

  // ---- the guest: the lobby text of today, no chip, no banner ----
  await expect(guest.getByTestId("not-recording-chip")).toBeHidden();
  await expect(guest.getByTestId("speech-banner")).toBeHidden();
  await expect(guest.getByTestId("take-own")).toContainText("Waiting for the host to start a take.");
  await expect(guest.getByTestId("rec-badge")).toBeHidden();

  // ---- the banner's button is "Start take": take 1 runs, chip and banner are gone, REC shows ----
  await banner.getByTestId("speech-banner-start").click();
  await expect(host.getByTestId("stop-take")).toBeVisible();
  await expect(host.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 });
  await expect(chip).toBeHidden();
  await expect(banner).toBeHidden();
  await expect(host.getByTestId("take-status")).toContainText("Take 1");
  await expect(guest.getByTestId("not-recording-chip")).toBeHidden();
  await expect(guest.getByTestId("speech-banner")).toBeHidden();

  // A running take holds the collector's post-production jobs for every session (ADR D11): leave none behind for the specs that run after this one.
  await stopTake(host);
});

test("a dismissed banner goes away, and ending a session without a take says that nothing was recorded", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { browser: speechBrowser, init: [shortRule] });
  const host = hostSeat.page;
  const messages: string[] = [];
  host.on("dialog", (dialog) => messages.push(dialog.message()));
  await prepareRecorder(host);
  await joinCall(host);

  const banner = host.getByTestId("speech-banner");
  await expect(banner).toBeVisible({ timeout: 60_000 });
  await banner.getByTestId("speech-banner-dismiss").click();
  await expect(banner).toBeHidden();
  await expect(host.getByTestId("not-recording-chip")).toBeVisible(); // the steady chip stays

  await openMoreMenu(host);
  await host.getByTestId("end-session").click();
  await expect.poll(() => messages.length).toBeGreaterThan(0);
  expect(messages[0]).toContain("Nothing has been recorded in this session.");
  expect(messages[0]).toContain("End the session?");
  await expect(host.getByTestId("session-ended")).toBeVisible({ timeout: 60_000 });
});

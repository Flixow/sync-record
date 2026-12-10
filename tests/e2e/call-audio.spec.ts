import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, expect, test } from "@playwright/test";
import {
  QUIET_VOICE_PEAK_DB,
  RoomHarness,
  endSession,
  expectCallTiles,
  expectRecordedTracks,
  expectRecording,
  joinCall,
  keepMicCaptures,
  launchE2EBrowser,
  launchNormalLevelBrowser,
  launchQuietVoiceBrowser,
  liveMicCaptures,
  maxVolumeDb,
  openPanel,
  participantByName,
  pidOf,
  prepareRecorder,
  expectHearing,
  removeE2EData,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// What the conversation does to the sound (ADR 0001, D9 and D10): the call's microphone is processed (echo cancellation) while the
// recorded track is raw, and a microphone that is too quiet is told so, without anyone touching the recording.

let browser: Browser;
let quietBrowser: Browser;
let normalBrowser: Browser;
let rooms: RoomHarness;
let mediaDir: string;

test.setTimeout(360_000);

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
  mediaDir = await mkdtemp(path.join(tmpdir(), "e2e-quiet-"));
  quietBrowser = await launchQuietVoiceBrowser(mediaDir); // a voice: the warning is about a person speaking, which a tone is not
  normalBrowser = await launchNormalLevelBrowser(mediaDir);
});

test.afterAll(async () => {
  await browser?.close();
  await quietBrowser?.close();
  await normalBrowser?.close();
  await rm(mediaDir, { recursive: true, force: true });
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

test("the call gets its own processed microphone, headphones or not, while the recording stays raw", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { init: [keepMicCaptures] });
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { init: [keepMicCaptures] });
  await prepareRecorder(host, true); // headphones on: nothing leaks from the speakers into the recorded microphone
  await prepareRecorder(bartek); // no headphones
  await joinCall(host);
  await joinCall(bartek);
  await expectCallTiles([host, bartek], 2);

  // ---- Bartek, no headphones: two captures, one processed for the call and one raw for the recording; he is not muted, and told why ----
  await expect.poll(async () => (await liveMicCaptures(bartek)).length, { message: "the call's own capture opened" }).toBe(2);
  const bartekCaptures = (await liveMicCaptures(bartek)).map((capture) => capture.echoCancellation).sort();
  expect(bartekCaptures, "one raw capture for the recording, one processed capture for the call").toEqual([false, true]);
  await expect(bartek.getByTestId("call-mute")).toHaveAttribute("aria-label", "Mute");
  await expect(bartek.getByTestId("call-joined-muted")).toBeHidden();
  await expect(bartek.getByTestId("echo-note")).toBeVisible();
  await expectHearing(host, "the host hears Bartek's processed microphone");

  // ---- Hanna, headphones: the same two captures (S-1218: the raw clone sent the microphone's hiss and low level as they were), no note ----
  await expect.poll(async () => (await liveMicCaptures(host)).length, { message: "the call's own capture opened with headphones too" }).toBe(2);
  expect((await liveMicCaptures(host)).map((capture) => capture.echoCancellation).sort(), "one raw capture for the recording, one processed capture for the call").toEqual([false, true]);
  await expect(host.getByTestId("call-mute")).toHaveAttribute("aria-label", "Mute");
  await expect(host.getByTestId("echo-note")).toBeHidden();
  await expectHearing(bartek, "Bartek hears Hanna");

  // ---- a take: what is recorded is the raw capture, whatever the call uses ----
  await startTake(host);
  await expectRecording([host, bartek]);
  await bartek.waitForTimeout(6000);
  expect((await liveMicCaptures(bartek)).map((capture) => capture.echoCancellation).sort(), "the take did not swap the captures").toEqual([false, true]);
  await stopTake(host);
  await endSession(host, [bartek]);

  const manifest = await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera"] }, minDurationSec: 3 });
  for (const name of ["Hanna", "Bartek"]) {
    const audio = participantByName(manifest, name).tracks.find((track) => track.kind === "audio");
    expect(audio?.settings, `${name}'s recorded microphone settings`).toMatchObject({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
  }
  expect(rooms.uncaughtErrors).toEqual([]);
});

test("a microphone that is too quiet is flagged during the take and can be dismissed; a normal one is not flagged", async () => {
  // Hanna and Bartek have a microphone of speech level (Chrome's default beep is full scale and would be flagged as clipping)
  const hostSeat = await rooms.createSession("Hanna", "en", { browser: normalBrowser });
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { browser: normalBrowser });
  const { page: quiet } = await rooms.joinAsGuest(hostSeat.invite, "Cichy", "en", { browser: quietBrowser });
  for (const page of [host, bartek, quiet]) await prepareRecorder(page);
  for (const page of [host, bartek, quiet]) await joinCall(page);
  await expectCallTiles([host, bartek, quiet], 3);

  await startTake(host);
  await expectRecording([host, bartek, quiet]);

  // the level policy looks at an 8 s window (and keeps the warning at least 4 s): it shows up after the first seconds of recording
  const warning = quiet.getByTestId("mic-warning");
  await expect(warning).toBeVisible({ timeout: 60_000 });
  await expect(warning).toHaveAttribute("data-state", "quiet");
  await expect(warning).toContainText(/quiet/i);
  for (const page of [host, bartek]) await expect(page.getByTestId("mic-warning"), "a normal microphone is not flagged").toBeHidden();

  // dismissed, it goes and is not shown again for the same state
  await quiet.getByTestId("mic-warning-dismiss").click();
  await expect(warning).toBeHidden();
  await quiet.waitForTimeout(8000);
  await expect(warning).toBeHidden();
  for (const page of [host, bartek]) await expect(page.getByTestId("mic-warning")).toBeHidden();
  await expect(quiet.getByTestId("rec-badge")).toBeVisible(); // a warning is advice: the recording was never touched

  await stopTake(host);
  await endSession(host, [bartek, quiet]);
  const manifest = await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "camera"], Cichy: ["audio", "camera"] },
    minDurationSec: 6,
    // Cichy's voice peaks at QUIET_VOICE_PEAK_DB on purpose; the speech has no pause long enough to leave the last 4 s silent
    audibleAboveDb: { Cichy: QUIET_VOICE_PEAK_DB - 12 },
  });
  // the file really is quiet (the flag was right), and the normal participants' are not
  const loudest = (name: string): number => {
    const participant = participantByName(manifest, name);
    const audio = participant.tracks.find((track) => track.kind === "audio");
    if (!audio) throw new Error(`${name} has no audio`);
    return maxVolumeDb(trackFile(sessionId, participant, audio));
  };
  expect(loudest("Cichy")).toBeLessThan(-46);
  expect(loudest("Cichy")).toBeGreaterThan(QUIET_VOICE_PEAK_DB - 6);
  expect(loudest("Bartek")).toBeGreaterThan(-32);
  expect(rooms.uncaughtErrors).toEqual([]);
});

/** Where a screenshot goes: `E2E_SHOTS_DIR` when set (to keep them for a report), else the output of the test. */
const shotPath = (name: string): string => (process.env.E2E_SHOTS_DIR ? path.join(process.env.E2E_SHOTS_DIR, name) : test.info().outputPath(name));

test("the host sees a live meter on every tile and the level at each guest's microphone, before any take; guests see no meters", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { browser: normalBrowser });
  const { page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { browser: normalBrowser });
  const { page: quiet } = await rooms.joinAsGuest(hostSeat.invite, "Cichy", "en", { browser: quietBrowser });
  const bartekId = pidOf(2, "Bartek");
  const quietId = pidOf(3, "Cichy");
  for (const page of [host, bartek, quiet]) await prepareRecorder(page);
  for (const page of [host, bartek, quiet]) await joinCall(page);
  await expectCallTiles([host, bartek, quiet], 3);

  // what I hear: a bar on the tile of each guest that follows the level of their sound as it arrives, after the sender's processing
  const fill = (id: string) => host.getByTestId(`call-meter-${id}`).locator(".call-meter-fill");
  const scale = async (id: string): Promise<number> => Number(/scaleY\(([\d.]+)\)/.exec((await fill(id).getAttribute("style")) ?? "")?.[1] ?? 0);
  await expect(host.getByTestId(`call-meter-${bartekId}`)).toBeVisible();
  await expect.poll(() => scale(bartekId), { timeout: 30_000 }).toBeGreaterThan(0.3); // a -12 dBFS microphone, after the call's processing
  await expect.poll(() => scale(quietId), { timeout: 30_000 }).toBeGreaterThan(0);
  // the call's auto gain lifts the quiet voice far above its -52 dBFS source (a bar of 0.13): the bar is not where "too quiet" comes from
  await expect.poll(() => scale(quietId), { timeout: 30_000, message: "the quiet voice arrives lifted" }).toBeGreaterThan(0.4);
  await expect(host.getByTestId(`call-meter-${bartekId}`)).toHaveAttribute("aria-label", /audio level/i);

  // what the guest's microphone gives: the state in the people drawer and on the tile, with no take running
  const drawer = await openPanel(host, "people");
  await expect(drawer.getByTestId(`roster-level-text-${bartekId}`)).toContainText(/fine/i, { timeout: 30_000 });
  await expect(drawer.getByTestId(`roster-level-text-${quietId}`)).toContainText(/too quiet/i, { timeout: 60_000 });
  await expect(drawer.getByTestId("level-warning-quiet")).toContainText("Cichy");
  await expect(drawer.getByTestId("level-warning-quiet")).not.toContainText("Bartek");
  await expect(host.getByTestId(`call-level-${quietId}`)).toContainText(/too quiet/i);
  await expect(host.getByTestId(`call-meter-${quietId}`)).toHaveAttribute("aria-label", /too quiet/i);
  await expect(host.getByTestId(`call-level-${bartekId}`)).toHaveCount(0);
  await drawer.getByTestId(`roster-level-${quietId}`).scrollIntoViewIfNeeded();
  await host.screenshot({ path: shotPath("people-drawer-too-quiet.png") });

  // a muted guest has no meter and is not "too quiet" any more
  await bartek.getByTestId("call-mute").click();
  await expect(host.getByTestId(`call-meter-${bartekId}`)).toBeHidden();
  await expect(drawer.getByTestId(`roster-level-text-${bartekId}`)).toContainText(/muted/i, { timeout: 20_000 });
  await bartek.getByTestId("call-mute").click();
  await expect(host.getByTestId(`call-meter-${bartekId}`)).toBeVisible();

  // levels are the host's tool: a guest sees no meter and no warning, on any tile
  await expect(quiet.locator(".call-meter:visible")).toHaveCount(0);
  await expect(quiet.locator('[data-testid^="call-level-"]')).toHaveCount(0);
  await expect(quiet.getByTestId("roster-level-text-" + bartekId)).toBeHidden();
  await host.getByTestId("panel-people").click(); // close the drawer for the picture of the stage
  await host.screenshot({ path: shotPath("stage-meters.png") });
  expect(rooms.uncaughtErrors).toEqual([]);
});

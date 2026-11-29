import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, expect, test } from "@playwright/test";
import {
  QUIET_MIC_PEAK_DB,
  RoomHarness,
  endSession,
  expectCallTiles,
  expectRecordedTracks,
  expectRecording,
  joinCall,
  keepMicCaptures,
  launchE2EBrowser,
  launchNormalLevelBrowser,
  launchQuietBrowser,
  liveMicCaptures,
  maxVolumeDb,
  participantByName,
  prepareRecorder,
  remoteAudioPeakDb,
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
  quietBrowser = await launchQuietBrowser(mediaDir);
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

test("without headphones the call gets its own processed microphone while the recording stays raw; with headphones there is one raw capture", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { init: [keepMicCaptures] });
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { init: [keepMicCaptures] });
  await prepareRecorder(host, "confirm"); // headphones on: nothing leaks from the speakers into the recorded microphone
  await prepareRecorder(bartek, "skip"); // no headphones
  await joinCall(host);
  await joinCall(bartek);
  await expectCallTiles([host, bartek], 2);

  // ---- Bartek, no headphones: two captures, one processed for the call and one raw for the recording; he is not muted, and told why ----
  await expect.poll(async () => (await liveMicCaptures(bartek)).length, { message: "the call's own capture opened" }).toBe(2);
  const bartekCaptures = (await liveMicCaptures(bartek)).map((capture) => capture.echoCancellation).sort();
  expect(bartekCaptures, "one raw capture for the recording, one processed capture for the call").toEqual([false, true]);
  await expect(bartek.getByTestId("call-mute")).toContainText("Mute");
  await expect(bartek.getByTestId("call-joined-muted")).toBeHidden();
  await expect(bartek.getByTestId("echo-note")).toBeVisible();
  expect(await remoteAudioPeakDb(host), "the host hears Bartek's processed microphone").toBeGreaterThan(-50);

  // ---- Hanna, headphones: the call and the recording share one raw capture, no note ----
  expect((await liveMicCaptures(host)).map((capture) => capture.echoCancellation)).toEqual([false]);
  await expect(host.getByTestId("echo-note")).toBeHidden();
  expect(await remoteAudioPeakDb(bartek), "Bartek hears Hanna").toBeGreaterThan(-50);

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
  });
  // the file really is quiet (the flag was right), and the normal participants' are not
  const loudest = (name: string): number => {
    const participant = participantByName(manifest, name);
    const audio = participant.tracks.find((track) => track.kind === "audio");
    if (!audio) throw new Error(`${name} has no audio`);
    return maxVolumeDb(trackFile(sessionId, participant, audio));
  };
  expect(loudest("Cichy")).toBeLessThan(-32);
  expect(loudest("Cichy")).toBeGreaterThan(QUIET_MIC_PEAK_DB - 6);
  expect(loudest("Bartek")).toBeGreaterThan(-32);
  expect(rooms.uncaughtErrors).toEqual([]);
});

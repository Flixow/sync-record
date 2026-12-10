import { type Browser, expect, test } from "@playwright/test";
import { liveKitMembers } from "../support/livekit-control.js";
import {
  RoomHarness,
  endSession,
  expectCallTiles,
  expectNoNotice,
  expectNotice,
  expectRecording,
  joinCall,
  openPanel,
  launchE2EBrowser,
  maxVolumeDb,
  participantByName,
  pidOf,
  prepareRecorder,
  remoteAudioPeakDb,
  expectHearing,
  removeE2EData,
  readManifest,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// The host's mute is a request to the real media server (ADR 0001, D6), not a flag in the page: the server mutes the guest's published
// microphone, the guest sees why, the others stop hearing them, the guest can unmute themselves, and none of it reaches the recording (I1).

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(360_000);

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
});

test.afterAll(async () => {
  await browser?.close();
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

/** What the media server says about the guest's microphone. */
async function microphoneOnServer(sessionId: string, pid: string): Promise<string | undefined> {
  return (await liveKitMembers(sessionId)).find((member) => member.identity === pid)?.microphone;
}

test("the host mutes a guest, then everybody: the real server mutes, the guest sees it and unmutes, the recorded audio is untouched", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const bartekId = pidOf(2, "Bartek");
  await prepareRecorder(host);
  await prepareRecorder(bartek);
  await joinCall(host);
  await joinCall(bartek);
  await expectCallTiles([host, bartek], 2);
  await expect.poll(() => microphoneOnServer(sessionId, bartekId)).toBe("live");
  await expectHearing(host, "the host hears Bartek before any mute");

  await startTake(host);
  await expectRecording([host, bartek]);
  await bartek.waitForTimeout(4000); // a stretch of unmuted recording to compare with

  // ---- mute one guest: the server, the guest's screen, the host's tile and what the host hears all agree ----
  const firstMuteFrom = Date.now();
  await openPanel(host, "people");
  await host.getByTestId(`roster-mute-${bartekId}`).click();
  await expect.poll(() => microphoneOnServer(sessionId, bartekId)).toBe("muted");
  await expectNotice(bartek, "call-muted-by-host");
  await expect(bartek.getByTestId("call-mute")).toHaveAttribute("aria-label", "Microphone: unmute");
  await expect(host.getByTestId(`call-muted-${bartekId}`)).toBeVisible();
  expect(await remoteAudioPeakDb(host, 3000), "the host hears nothing of a muted guest").toBeLessThan(-60);
  await bartek.waitForTimeout(5000);
  const firstMuteTo = Date.now();

  // ---- the guest unmutes himself: nothing forces him to stay silent ----
  await bartek.getByTestId("call-mute").click();
  await expectNoNotice(bartek, "call-muted-by-host");
  await expect(bartek.getByTestId("call-mute")).toHaveAttribute("aria-label", "Microphone: mute");
  await expect.poll(() => microphoneOnServer(sessionId, bartekId)).toBe("live");
  await expect(host.getByTestId(`call-muted-${bartekId}`)).toHaveCount(0);
  await expectHearing(host, "the host hears Bartek again");
  await bartek.waitForTimeout(3000);

  // ---- mute everyone ----
  const secondMuteFrom = Date.now();
  await host.getByTestId("mute-all").click();
  await expect.poll(() => microphoneOnServer(sessionId, bartekId)).toBe("muted");
  await expectNotice(bartek, "call-muted-by-host");
  await expect(host.getByTestId(`call-muted-${bartekId}`)).toBeVisible();
  expect(await microphoneOnServer(sessionId, pidOf(1, "Hanna")), "the host is not muted by mute-all").toBe("live");
  await expect(host.getByTestId("call-muted-p1-hanna")).toHaveCount(0);
  await bartek.waitForTimeout(6000);
  const secondMuteTo = Date.now();
  await bartek.getByTestId("call-mute").click();
  await expect.poll(() => microphoneOnServer(sessionId, bartekId)).toBe("live");
  await bartek.waitForTimeout(3000);

  await stopTake(host);
  await endSession(host, [bartek]);

  // ---- Bartek's recorded audio has the same level while he was muted in the call as when he was not ----
  const manifest = await readManifest(sessionId);
  const bartekAudio = participantByName(manifest, "Bartek").tracks.find((track) => track.kind === "audio");
  if (!bartekAudio) throw new Error("Bartek has no audio recording");
  const file = trackFile(sessionId, participantByName(manifest, "Bartek"), bartekAudio);
  // The recording's clock is the server's (estimated within a few hundred ms); a margin of two seconds keeps the windows inside the muted stretch.
  const start = bartekAudio.startServerMsEstimated;
  const reference = maxVolumeDb(file, { fromSeconds: 1, windowSeconds: 2.5 });
  expect(reference, "reference level before any mute").toBeGreaterThan(-50);
  for (const [from, to] of [
    [firstMuteFrom, firstMuteTo],
    [secondMuteFrom, secondMuteTo],
  ] as const) {
    const level = maxVolumeDb(file, { fromSeconds: (from - start) / 1000 + 2, windowSeconds: (to - from) / 1000 - 3 });
    expect(level, `recorded level while muted in the call (${((to - from) / 1000).toFixed(1)} s window)`).toBeGreaterThan(-50);
    expect(Math.abs(level - reference), "same level as before the mute").toBeLessThan(10);
  }
  expect(bartekAudio.endReason).toBe("takeStopped");
  expect(rooms.uncaughtErrors).toEqual([]);
});

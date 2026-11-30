import { type Browser, expect, test } from "@playwright/test";
import type { Manifest, ManifestParticipant, ManifestTrack, TrackKind } from "../../src/shared/protocol.js";
import {
  type HostSeat,
  RoomHarness,
  endSession,
  expectBackInConversation,
  expectCallTiles,
  expectRecordedTracks,
  expectRecording,
  expectUploadsComplete,
  expectVideoFlowing,
  joinCall,
  launchE2EBrowser,
  openPanel,
  noteTakeStart,
  participantByName,
  pidOf,
  prepareRecorder,
  expectHearing,
  removeE2EData,
  startTake,
  stopTake,
} from "../support/room-e2e.js";
import { startCuttableProxy, type CuttableProxy } from "../support/tcp-proxy.js";

// Host-controlled takes (ADR 0001, D5) against the real livekit-server: the host presses one button, everybody who is ready records
// by themselves, somebody who is not ready joins the running take late, a stop returns everybody to the conversation with the call
// untouched. Participants never press Start themselves in the first test; the second one is about what must NOT start a recording.

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(420_000);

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

/** The tracks of a participant that started inside a take (by the estimated server time of their start; the clock may be off by `slackMs`). */
function tracksInTake(manifest: Manifest, participant: ManifestParticipant, take: number, kind: TrackKind, slackMs = 500): ManifestTrack[] {
  const found = manifest.takes?.find((item) => item.number === take);
  if (!found) throw new Error(`no take ${take} in the manifest`);
  const end = found.endedAtServerMs ?? Number.POSITIVE_INFINITY;
  return participant.tracks.filter((track) => track.kind === kind && track.startServerMsEstimated >= found.startedAtServerMs - slackMs && track.startServerMsEstimated <= end + slackMs);
}

test("the host starts two takes: the ready guest records by itself, the guest who is not ready joins late, a stop leaves the conversation running", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const { page: celina } = await rooms.joinAsGuest(hostSeat.invite, "Celina");
  const bartekId = pidOf(2, "Bartek");
  const celinaId = pidOf(3, "Celina");
  const everyone = [host, bartek, celina];

  // ---- Hanna and Bartek are ready; Celina only joins the conversation (which asks for the microphone itself) and has given no consent ----
  await prepareRecorder(host);
  await prepareRecorder(bartek);
  for (const page of everyone) await joinCall(page);
  await expectCallTiles(everyone, 3);
  await expect(host.getByTestId(`ready-${bartekId}`)).toHaveAttribute("data-readiness", "ready");
  await expect(host.getByTestId(`ready-${celinaId}`)).toHaveAttribute("data-readiness", "notReady");
  await expect(host.getByTestId("take-hint")).toBeVisible(); // "some people have not finished preparing"
  for (const page of everyone) await expect(page.getByTestId("rec-badge")).toBeHidden(); // nothing records before the host's click
  await expect(bartek.getByTestId("start-take")).toBeHidden(); // only the host has the button

  // ---- take 1: one click of the host. Bartek records by himself, Celina is told what she still needs and starts late ----
  const clicked1 = await startTake(host);
  await expectRecording([host, bartek]);
  noteTakeStart("take 1, host", clicked1);
  noteTakeStart("take 1, ready guest", clicked1);
  await expect(celina.getByTestId("take-banner")).toBeVisible();
  await expect(celina.getByTestId("take-banner-missing")).toContainText("your consent");
  await expect(celina.getByTestId("take-banner-missing")).toContainText("headphones");
  await expect(celina.getByTestId("take-banner-start")).toBeDisabled();
  await expect(celina.getByTestId("rec-badge")).toBeHidden();
  await expect(host.getByTestId(`ready-${bartekId}`)).toHaveAttribute("data-readiness", "recording");
  await expect(host.getByTestId(`ready-${celinaId}`)).toHaveAttribute("data-readiness", "notReady");
  await celina.waitForTimeout(3000); // she is not recording after a while either: nothing starts her recording

  await celina.getByTestId("hp-skip").click();
  await celina.getByTestId("consent").check();
  await expect(celina.getByTestId("take-banner-start")).toBeEnabled();
  const celinaClick = Date.now();
  await celina.getByTestId("take-banner-start").click();
  await expect(celina.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 });
  noteTakeStart("take 1, late guest", celinaClick);
  await expect(celina.getByTestId("take-banner")).toBeHidden();
  await expect(host.getByTestId(`ready-${celinaId}`)).toHaveAttribute("data-readiness", "recording");
  await host.waitForTimeout(6000);

  // ---- the host stops: everybody is back in the conversation, the call and its media never stopped, the uploads complete ----
  await stopTake(host);
  await expectBackInConversation(everyone, 3);
  for (const page of everyone) await expectVideoFlowing(page);
  await expectHearing(host, "sound of the guests after the take");
  await expectHearing(celina, "sound of the others after the take");
  for (const page of everyone) await expectUploadsComplete(page);
  await expect(host.getByTestId("take-uploads")).toBeVisible(); // "Take 1 saved"
  await expect(host.getByTestId("take-upload-mine")).toHaveAttribute("data-done", "true");

  // ---- take 2: all three are ready now and record by themselves (wait for the roster to say so: the devices were re-opened) ----
  for (const id of [bartekId, celinaId]) await expect(host.getByTestId(`ready-${id}`)).toHaveAttribute("data-readiness", "ready");
  const clicked2 = await startTake(host);
  await expectRecording(everyone);
  noteTakeStart("take 2, everybody", clicked2);
  for (const page of everyone) await expect(page.getByTestId("take-banner")).toBeHidden();
  await host.waitForTimeout(8000);
  await stopTake(host);
  await expectBackInConversation(everyone, 3);
  for (const page of everyone) await expectVideoFlowing(page);
  for (const page of everyone) await expectUploadsComplete(page);

  // ---- the host ends the session; only now do the others get the "finished" screen ----
  await endSession(host, [bartek, celina]);

  // ---- what the collector has: two takes, every participant's recordings of the takes they were in, whole and not silent ----
  const manifest = await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "audio", "camera", "camera"], Bartek: ["audio", "audio", "camera", "camera"], Celina: ["audio", "audio", "camera", "camera"] },
    minDurationSec: 4,
  });
  expect(manifest.takes?.map((take) => take.number)).toEqual([1, 2]);
  const [take1, take2] = manifest.takes ?? [];
  expect(take1?.endedAtServerMs, "take 1 has an end").not.toBeNull();
  expect(take2?.endedAtServerMs, "take 2 has an end").not.toBeNull();
  expect(take1?.endedAtServerMs ?? 0, "take 1 ended before take 2 began").toBeLessThan(take2?.startedAtServerMs ?? 0);

  for (const name of ["Hanna", "Bartek", "Celina"]) {
    const participant = participantByName(manifest, name);
    expect(participant.status, `${name} is still in the session at the end`).toBeUndefined();
    for (const take of [1, 2]) {
      for (const kind of ["audio", "camera"] as const) {
        const found = tracksInTake(manifest, participant, take, kind);
        expect(found.length, `${name} ${kind} recordings in take ${take}: exactly one, not restarted and not duplicated`).toBe(1);
        const started = found[0]?.startServerMsEstimated ?? 0;
        const takeStart = manifest.takes?.[take - 1]?.startedAtServerMs ?? 0;
        // every recording of a take starts after the host's click (the clock estimate is good to a few hundred ms)
        expect(started, `${name} ${kind} take ${take} starts after the host's click`).toBeGreaterThanOrEqual(takeStart - 500);
        expect(found[0]?.endReason, `${name} ${kind} take ${take} ended with the take`).toBe("takeStopped");
      }
    }
  }
  // the ready people started within seconds of the click; Celina's take 1 started when she pressed Start, well after it
  const hannaTake1 = tracksInTake(manifest, participantByName(manifest, "Hanna"), 1, "audio")[0];
  const bartekTake1 = tracksInTake(manifest, participantByName(manifest, "Bartek"), 1, "audio")[0];
  const celinaTake1 = tracksInTake(manifest, participantByName(manifest, "Celina"), 1, "audio")[0];
  const takeOneStart = take1?.startedAtServerMs ?? 0;
  expect((bartekTake1?.startServerMsEstimated ?? 0) - takeOneStart, "Bartek started by himself, promptly").toBeLessThan(30_000);
  expect((hannaTake1?.startServerMsEstimated ?? 0) - takeOneStart, "the host started promptly").toBeLessThan(30_000);
  expect((celinaTake1?.startServerMsEstimated ?? 0) - takeOneStart, "Celina joined the running take late").toBeGreaterThan(3000);
  expect(rooms.uncaughtErrors).toEqual([]);
});

test("a guest's reload, event stream reconnect and own Stop never start a recording; only the guest does", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  // Bartek reaches the collector through a proxy that the test can cut (his event stream is the point of the test)
  const proxy = await startCuttableProxy(Number(new URL(test.info().project.use.baseURL ?? "").port));
  try {
    await runResilience(hostSeat, proxy);
  } finally {
    await proxy.close();
  }
});

async function runResilience(hostSeat: HostSeat, proxy: CuttableProxy): Promise<void> {
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { origin: proxy.origin });
  await prepareRecorder(host);
  await prepareRecorder(bartek);
  await joinCall(host);
  await joinCall(bartek);
  await expectCallTiles([host, bartek], 2);

  await startTake(host);
  await expectRecording([host, bartek]);
  await bartek.waitForTimeout(3000);

  // ---- Bartek presses Stop for himself: his recording ends, the take and the conversation go on ----
  await openPanel(bartek, "recording");
  await bartek.getByTestId("stop-recording").click();
  await expect(bartek.getByTestId("rec-badge")).toBeHidden({ timeout: 30_000 });
  await expect(bartek.getByTestId("call-leave")).toBeVisible();
  await expect(host.getByTestId("rec-badge")).toBeVisible();
  await expect(bartek.getByTestId("take-banner")).toBeVisible();
  await expect(bartek.getByTestId("take-banner-missing")).toContainText("Nothing is missing");
  await expectVideoFlowing(bartek);

  // ---- the event stream is cut and comes back: the collector replays the running take, which must not start him again ----
  proxy.cut();
  await expect(bartek.getByTestId("offline")).toBeVisible({ timeout: 30_000 });
  await expect(bartek.getByTestId("offline")).toBeHidden({ timeout: 60_000 });
  await bartek.waitForTimeout(5000);
  await expect(bartek.getByTestId("rec-badge")).toBeHidden();
  await expect(bartek.getByTestId("take-banner")).toBeVisible();

  // ---- he starts again himself (a second segment of the same take) ... ----
  await bartek.getByTestId("take-banner-start").click();
  await expect(bartek.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 });
  await expect(bartek.getByTestId("take-banner")).toBeHidden();
  // This segment ends in a reload (a crash for the recorder: its last chunk may never be written), and every track must last more than 2 s at the end
  // (minDurationSec below). 3 s of recording left a file of 1.999 s once on the runner; 5 s leaves a margin of a chunk or two.
  await bartek.waitForTimeout(5000);

  // ---- ... and reloads the page in the middle of the take: the page comes back to a running take it is not recording and does not start anything ----
  await bartek.reload();
  await expect(bartek.getByTestId("session-id")).toBeVisible();
  await expect(bartek.getByTestId("take-banner")).toBeVisible({ timeout: 30_000 });
  await expect(bartek.getByTestId("take-banner-start")).toBeDisabled(); // setup has to be done again (consent, headphones): nothing starts by itself
  await bartek.waitForTimeout(6000);
  await expect(bartek.getByTestId("rec-badge")).toBeHidden();
  await expect(host.getByTestId("rec-badge")).toBeVisible(); // the host's recording was never touched

  await stopTake(host);
  await expectUploadsComplete(host);
  await expectUploadsComplete(bartek); // what the closed page recorded was found on the device and uploaded
  await endSession(host, [bartek]);

  const manifest = await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "audio", "camera", "camera"] },
    minDurationSec: 2,
  });
  const bartekTracks = participantByName(manifest, "Bartek").tracks;
  expect(bartekTracks.filter((track) => track.kind === "audio").map((track) => track.endReason).sort(), "Bartek's own Stop, then the page that was reloaded").toEqual(["crash", "stopped"]);
  expect(bartekTracks.filter((track) => track.kind === "audio").map((track) => track.segment).sort()).toEqual([1, 2]);
  expect(manifest.takes?.map((take) => take.number)).toEqual([1]);
  expect(rooms.uncaughtErrors).toEqual([]);
}

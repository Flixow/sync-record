import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  endSession,
  expectBackInConversation,
  expectCallTiles,
  expectRecordedTracks,
  expectRecording,
  joinCall,
  openPanel,
  launchE2EBrowser,
  participantByName,
  pidOf,
  prepareRecorder,
  removeE2EData,
  startTake,
  stopTake,
} from "../support/room-e2e.js";

// A guest's microphone track ends in the middle of a take (device unplugged, permission taken away). The host is told who it is while the
// microphone is not recorded, the guest's recording goes on with a second audio segment of the same take, and the camera never stops.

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

interface MicProbe {
  tracks: MediaStreamTrack[];
  blocked: boolean;
}
type ProbeWindow = Window & { __mic?: MicProbe };

/** Runs before the app: remembers every audio track the page gets, and lets the test refuse new microphone streams for a while. */
function installMicProbe(): void {
  const probe: MicProbe = { tracks: [], blocked: false };
  (window as ProbeWindow).__mic = probe;
  const track = (stream: MediaStream): MediaStream => {
    for (const item of stream.getAudioTracks()) probe.tracks.push(item);
    return stream;
  };
  const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (probe.blocked && constraints?.audio) throw new DOMException("The device is busy", "NotReadableError");
    return track(await getUserMedia(constraints));
  };
  const clone = MediaStreamTrack.prototype.clone;
  MediaStreamTrack.prototype.clone = function cloneAndRemember(this: MediaStreamTrack) {
    const copy = clone.call(this);
    if (copy.kind === "audio") probe.tracks.push(copy);
    return copy;
  };
}

test("a guest's microphone ends mid-take: the host sees who, the camera goes on, the microphone comes back as a second segment", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek", "en", { init: [installMicProbe] });
  const bartekId = pidOf(2, "Bartek");
  await prepareRecorder(host);
  await prepareRecorder(bartek);
  for (const page of [host, bartek]) await joinCall(page);
  await expectCallTiles([host, bartek], 2);

  await startTake(host);
  await expectRecording([host, bartek]);
  await host.waitForTimeout(4000);
  await expect(host.getByTestId("mic-alerts-banner")).toBeHidden();

  // The device refuses to open again for a few seconds, then the track ends: this is the time the host should see the warning in.
  await bartek.evaluate(() => {
    const probe = (window as ProbeWindow).__mic;
    if (!probe) throw new Error("no microphone probe");
    probe.blocked = true;
    for (const item of probe.tracks) if (item.readyState === "live") item.dispatchEvent(new Event("ended"));
  });
  await expect(host.getByTestId(`mic-alert-${bartekId}`)).toBeVisible({ timeout: 20_000 });
  await expect(host.getByTestId(`mic-alert-${bartekId}`)).toContainText("Bartek");
  await expect(host.getByTestId("mic-alerts-banner")).toHaveAttribute("role", "alert");
  await openPanel(host, "people");
  await expect(host.getByTestId(`roster-mic-${bartekId}`)).toBeVisible();
  await expect(bartek.getByTestId("mic-lost")).toBeVisible();
  await bartek.waitForTimeout(1500);
  await bartek.evaluate(() => {
    const probe = (window as ProbeWindow).__mic;
    if (probe) probe.blocked = false;
  });

  // The next attempt opens the microphone: the warning goes, the take is still running for everybody.
  await expect(host.getByTestId(`mic-alert-${bartekId}`)).toBeHidden({ timeout: 30_000 });
  await expect(bartek.getByTestId("mic-lost")).toBeHidden();
  await expect(bartek.getByTestId("rec-badge")).toBeVisible();
  await host.waitForTimeout(5000);

  await stopTake(host);
  await expectBackInConversation([host, bartek], 2);
  await endSession(host, [bartek]);

  const manifest = await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"], Bartek: ["audio", "audio", "camera"] }, minDurationSec: 2 });
  const guest = participantByName(manifest, "Bartek");
  const segments = guest.tracks.filter((track) => track.kind === "audio").sort((a, b) => a.segment - b.segment);
  expect(segments.map((track) => track.segment)).toEqual([1, 2]);
  expect(segments[0]).toMatchObject({ endReason: "trackEnded", startedBy: "take" });
  expect(segments[1]).toMatchObject({ startedBy: "recovery" });
  expect(segments[1]?.startClientMs ?? 0).toBeGreaterThan(segments[0]?.endClientMs ?? Number.POSITIVE_INFINITY); // the gap is kept
  expect(guest.capture?.map((item) => item.event)).toContain("lost");
  expect(guest.capture?.some((item) => item.event === "reacquire" && item.result === "ok")).toBe(true);
  expect(guest.capture?.some((item) => item.event === "reacquire" && item.result === "failed")).toBe(true);
});

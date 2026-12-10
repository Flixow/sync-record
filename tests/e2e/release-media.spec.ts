import { type Browser, type Page, expect, test } from "@playwright/test";
import { RoomHarness, endSession, expectRecordedTracks, expectRecording, joinCall, launchE2EBrowser, prepareRecorder, removeE2EData, startTake, stopTake } from "../support/room-e2e.js";

// S-1218: the camera light of the browser stays lit for as long as the page holds a camera or microphone track. After the conversation is
// left, and when the tab closes, no track that the page made (a device capture or a clone of one) may be live. The recording of a person who
// leaves the conversation during a take goes on and is finalised and uploaded; its devices end with it.

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(300_000);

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

interface Held {
  __held?: MediaStreamTrack[];
}

/** Keeps every track `getUserMedia` and `getDisplayMedia` hand out and every clone of a track; and, after the app's own `pagehide` handler, writes what is still live to localStorage. */
function keepEveryTrack(): void {
  const held = ((window as unknown as Held).__held = [] as MediaStreamTrack[]);
  const devices = navigator.mediaDevices;
  let listening = false;
  const watchPageHide = (): void => {
    if (listening) return;
    listening = true; // registered when the first device opens, so after the app's own handler: it runs last
    window.addEventListener("pagehide", () => {
      localStorage.setItem("held-at-pagehide", JSON.stringify(held.filter((track) => track.readyState === "live").map((track) => track.kind)));
    });
  };
  for (const name of ["getUserMedia", "getDisplayMedia"] as const) {
    const original = devices[name].bind(devices) as (constraints?: unknown) => Promise<MediaStream>;
    (devices as unknown as Record<string, unknown>)[name] = async (constraints?: unknown) => {
      const stream = await original(constraints);
      watchPageHide();
      held.push(...stream.getTracks());
      return stream;
    };
  }
  const clone = MediaStreamTrack.prototype.clone;
  MediaStreamTrack.prototype.clone = function (this: MediaStreamTrack) {
    const copy = clone.call(this);
    held.push(copy);
    return copy;
  };
}

const liveTracks = (page: Page): Promise<string[]> =>
  page.evaluate(() => ((window as unknown as Held).__held ?? []).filter((track) => track.readyState === "live").map((track) => `${track.kind}`));

test("leaving the conversation ends every local track; joining again opens them again; closing the tab leaves none live", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { init: [keepEveryTrack] });
  const { page: host, context } = hostSeat;
  await prepareRecorder(host);
  await joinCall(host);
  await expect.poll(() => liveTracks(host), { message: "the conversation holds the camera and the microphone" }).toContain("video");
  expect(await liveTracks(host)).toContain("audio");

  await host.getByTestId("call-leave").click();
  await expect(host.getByTestId("call-join")).toBeVisible();
  await expect.poll(() => liveTracks(host), { message: "nothing live after leaving" }).toEqual([]);

  // the same page joins again: the devices open again and the picture is back
  await joinCall(host);
  await expect.poll(() => liveTracks(host)).toContain("video");

  // the tab is closed with the conversation running: at the end of `pagehide` (after the app's handler) nothing is live
  await context.newPage().then((other) => other.goto("/"));
  await host.close({ runBeforeUnload: false });
  const other = context.pages()[0]!;
  expect(await other.evaluate(() => localStorage.getItem("held-at-pagehide")), "tracks still live when the page was hidden").toBe("[]");
});

test("leaving the conversation during a take: the recording goes on, is finalised and uploaded, and every track ends with it", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { init: [keepEveryTrack] });
  const { page: host, sessionId } = hostSeat;
  await prepareRecorder(host);
  await joinCall(host);
  await startTake(host);
  await expectRecording([host]);
  await host.waitForTimeout(3000);

  await host.getByTestId("call-leave").click();
  await expect(host.getByTestId("call-join")).toBeVisible();
  await host.waitForTimeout(4000);
  await expect(host.getByTestId("rec-badge")).toBeVisible(); // the local recording is not touched by leaving the call
  expect(await liveTracks(host), "the recorders still hold their devices").toContain("audio");

  await stopTake(host);
  await expect(host.getByTestId("rec-badge")).toBeHidden({ timeout: 30_000 });
  await expect.poll(() => liveTracks(host), { message: "nothing live once the take is finalised" }).toEqual([]);
  await endSession(host, []);
  await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"] }, minDurationSec: 2 });
});

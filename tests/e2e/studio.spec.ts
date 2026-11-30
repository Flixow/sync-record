import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { type Browser, expect, test } from "@playwright/test";
import {
  RoomHarness,
  durationSec,
  endSession,
  expectCallTiles,
  joinCall,
  launchE2EBrowser,
  participantByName,
  prepareRecorder,
  readManifest,
  removeE2EData,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// The shared virtual studio (ADR 0001, D17): the host picks a studio, two people sit on different seats, a take records, and the result
// has a raw camera file and a studio camera file per person. A second take without the studio is the reference: the raw camera file of
// the studio take must be of the same size class and duration, because the studio never touches the raw recording.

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

const TAKE_MS = 9000;

function videoWidth(file: string): number {
  return Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width", "-of", "csv=p=0", file]).toString().trim());
}

test("a studio take records the raw camera and the studio camera per person, and the raw one matches a take without the studio", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const { page: bartek } = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const pages = [host, bartek];

  await prepareRecorder(host);
  await prepareRecorder(bartek);
  for (const page of pages) await joinCall(page);
  await expectCallTiles(pages, 2);

  // ---- the host picks the studio; the guest has no studio control for it, only a seat ----
  await host.getByTestId("call-studio").click();
  await expect(host.getByTestId("studio-host-group")).toBeVisible();
  await host.getByTestId("studio-loft").click();
  await expect(host.getByTestId("studio-loft")).toHaveAttribute("aria-checked", "true");
  await host.getByTestId("studio-seat-3").click();
  await expect(host.getByTestId("studio-seat-3")).toHaveAttribute("aria-checked", "true");

  await bartek.getByTestId("call-studio").click();
  await expect(bartek.getByTestId("studio-host-group")).toBeHidden();
  await expect(bartek.getByTestId("studio-seat-group")).toBeVisible();
  await expect(bartek.getByTestId("studio-seat-3")).toBeDisabled(); // the host sits there
  await bartek.getByTestId("studio-seat-5").click();
  await expect(bartek.getByTestId("studio-seat-5")).toHaveAttribute("aria-checked", "true");
  for (const page of pages) await expect(page.getByTestId("studio-state")).toContainText(/studio is on/i, { timeout: 90_000 });
  for (const page of pages) await page.keyboard.press("Escape");

  // ---- take 1 with the studio ----
  await startTake(host);
  await host.waitForTimeout(TAKE_MS);
  await stopTake(host);

  // ---- take 2 without the studio: the reference ----
  await host.getByTestId("call-studio").click();
  await host.getByTestId("studio-none").click();
  await expect(host.getByTestId("studio-none")).toHaveAttribute("aria-checked", "true");
  await host.keyboard.press("Escape");
  await startTake(host);
  await host.waitForTimeout(TAKE_MS);
  await stopTake(host);
  await endSession(host, [bartek]);

  const manifest = await readManifest(sessionId);
  expect(manifest.takes?.length).toBe(2);
  const seats: number[] = [];
  for (const name of ["Hanna", "Bartek"]) {
    const person = participantByName(manifest, name);
    const kinds = person.tracks.map((track) => `${track.take}:${track.kind}`).sort();
    expect(kinds, `${name} tracks`).toEqual(["1:audio", "1:camera", "1:studio", "2:audio", "2:camera"]);
    for (const track of person.tracks) expect(track.status, `${name} ${track.kind} of take ${track.take}`).toBe("ok");

    const studio = person.tracks.find((track) => track.kind === "studio");
    expect(studio?.studio?.id).toBe("loft");
    seats.push(studio?.studio?.seat ?? -1);
    expect(studio?.startServerMsEstimated).toBeGreaterThan(0);
    expect(studio?.endClientMs).not.toBeNull();
    expect(videoWidth(trackFile(sessionId, person, studio!))).toBe(1280);

    const rawWithStudio = person.tracks.find((track) => track.kind === "camera" && track.take === 1)!;
    const rawReference = person.tracks.find((track) => track.kind === "camera" && track.take === 2)!;
    const withFile = trackFile(sessionId, person, rawWithStudio);
    const referenceFile = trackFile(sessionId, person, rawReference);
    expect(Math.abs(durationSec(withFile) - durationSec(referenceFile)), `${name} raw duration`).toBeLessThan(2.5);
    const ratio = statSync(withFile).size / statSync(referenceFile).size;
    expect(ratio, `${name} raw size ratio ${ratio.toFixed(2)}`).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(2);
  }
  expect(new Set(seats).size, `seats ${seats.join(",")}`).toBe(2);
});

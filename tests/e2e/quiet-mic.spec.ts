import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import {
  LAPTOP_VOICE_PEAK_DB,
  QUIET_VOICE_PEAK_DB,
  RoomHarness,
  expectCallTiles,
  joinCall,
  launchLaptopVoiceBrowser,
  launchQuietVoiceBrowser,
  launchSilentMicBrowser,
  openPanel,
  pidOf,
  prepareRecorder,
  remoteAudioPeakDb,
  removeE2EData,
} from "../support/room-e2e.js";

// The private warning "Your voice is very quiet" (S-1138). Everybody here has no headphones, so the call sends its own processed
// capture (echo cancellation, noise suppression, auto gain) while the recording stays raw: the setup of a built-in laptop microphone.
// A voice at the raw level of such a microphone is not called quiet, while the call carries it at a normal level; a voice far too quiet
// for the recording is; a microphone that delivers digital silence (muted in the system) gets the "we hear nothing" warning as before.

let laptopBrowser: Browser;
let quietBrowser: Browser;
let silentBrowser: Browser;
let rooms: RoomHarness;
let mediaDir: string;

test.setTimeout(300_000);

test.beforeAll(async () => {
  mediaDir = await mkdtemp(path.join(tmpdir(), "e2e-quiet-mic-"));
  laptopBrowser = await launchLaptopVoiceBrowser(mediaDir);
  quietBrowser = await launchQuietVoiceBrowser(mediaDir);
  silentBrowser = await launchSilentMicBrowser(mediaDir);
});

test.afterAll(async () => {
  await laptopBrowser?.close();
  await quietBrowser?.close();
  await silentBrowser?.close();
  await rm(mediaDir, { recursive: true, force: true });
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(laptopBrowser);
});

test.afterEach(async () => {
  await rooms.finish();
});

/** The warning is up (its element shown by the page; wherever the notices are drawn) or not. */
const warningShown = async (page: Page): Promise<string | null> => {
  const warning = page.getByTestId("mic-warning");
  return (await warning.evaluate((element) => (element as HTMLElement).hidden)) ? null : await warning.getAttribute("data-state");
};

/** No page shows a mic warning at any of `seconds` checks one second apart. */
async function expectNoWarningFor(pages: readonly Page[], seconds: number): Promise<void> {
  for (let second = 0; second < seconds; second += 1) {
    for (const page of pages) expect(await warningShown(page), `no mic warning (check ${second + 1} of ${seconds})`).toBeNull();
    await pages[0]?.waitForTimeout(1000);
  }
}

/** A measured level for the run's report: a test annotation and a `LEVELS` line on stdout. */
function note(text: string): void {
  test.info().annotations.push({ type: "levels", description: text });
  console.log(`LEVELS ${text}`);
}

test("a laptop microphone at a normal distance is not called quiet, and the call carries it at a normal level", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en");
  const { page: host } = hostSeat;
  const { page: daniel } = await rooms.joinAsGuest(hostSeat.invite, "Daniel", "en");
  const danielId = pidOf(2, "Daniel");
  for (const page of [host, daniel]) await prepareRecorder(page);
  for (const page of [host, daniel]) await joinCall(page);
  await expectCallTiles([host, daniel], 2);

  // what Hanna hears of Daniel: his -36 dBFS raw voice after the call's auto gain
  let heardDb = -200;
  await expect
    .poll(async () => (heardDb = await remoteAudioPeakDb(host, 3000)), { message: "the call carries the laptop voice at a normal level", timeout: 30_000 })
    .toBeGreaterThan(-20);
  note(`raw voice ${LAPTOP_VOICE_PEAK_DB} dBFS peak; heard by the other side ${heardDb.toFixed(1)} dBFS peak`);

  // three times the policy's 8 s window, with both talking all along
  await expectNoWarningFor([host, daniel], 25);
  const drawer = await openPanel(host, "people");
  await expect(drawer.getByTestId(`roster-level-text-${danielId}`)).toContainText(/fine/i, { timeout: 20_000 });
  note(`host drawer for Daniel: ${await drawer.getByTestId(`roster-level-text-${danielId}`).textContent()}`);
  expect(rooms.uncaughtErrors).toEqual([]);
});

test("a voice far too quiet for the recording is warned about, a silent microphone gets the silent warning, a laptop voice nothing", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en");
  const { page: host } = hostSeat;
  const { page: quiet } = await rooms.joinAsGuest(hostSeat.invite, "Cichy", "en", { browser: quietBrowser });
  const { page: silent } = await rooms.joinAsGuest(hostSeat.invite, "Niemy", "en", { browser: silentBrowser });
  const quietId = pidOf(2, "Cichy");
  const silentId = pidOf(3, "Niemy");
  for (const page of [host, quiet, silent]) await prepareRecorder(page);
  for (const page of [host, quiet, silent]) await joinCall(page);
  await expectCallTiles([host, quiet, silent], 3);

  await expect.poll(() => warningShown(quiet), { message: `a ${QUIET_VOICE_PEAK_DB} dBFS voice is too quiet`, timeout: 60_000 }).toBe("quiet");
  await expect(quiet.getByTestId("mic-warning")).toContainText(/quiet/i);
  await expect.poll(() => warningShown(silent), { message: "digital silence is the silent warning", timeout: 60_000 }).toBe("silent");
  await expect(silent.getByTestId("mic-warning")).toContainText(/hear nothing/i);
  expect(await warningShown(host), "the laptop voice of the host is not flagged").toBeNull();

  // the host's view of the guests' microphones says the same
  const drawer = await openPanel(host, "people");
  await expect(drawer.getByTestId(`roster-level-text-${quietId}`)).toContainText(/too quiet/i, { timeout: 30_000 });
  await expect(drawer.getByTestId(`roster-level-text-${silentId}`)).toContainText(/no sound/i, { timeout: 30_000 });
  for (const id of [quietId, silentId]) note(`host drawer for ${id}: ${await drawer.getByTestId(`roster-level-text-${id}`).textContent()}`);

  // and the quiet one stays flagged while that voice goes on: no flapping
  for (let second = 0; second < 10; second += 1) {
    expect(await warningShown(quiet)).toBe("quiet");
    await quiet.waitForTimeout(1000);
  }
  expect(await warningShown(host)).toBeNull();
  expect(rooms.uncaughtErrors).toEqual([]);
});

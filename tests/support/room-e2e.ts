// Building blocks of the end-to-end specs that run a session with several browsers: create a session, join guests in separate
// contexts with fake devices, set the recorders up, join the conversation, start and end a take, and read what the collector wrote
// (manifest, track files) with ffmpeg checks for "not silent" and "not black". Specs compose these; they do not copy them.
//
//   let browser: Browser;
//   let rooms: RoomHarness;
//   test.beforeAll(async () => { browser = await launchE2EBrowser(); });
//   test.afterAll(async () => { await browser?.close(); await removeE2EData(); });
//   test.beforeEach(() => { rooms = new RoomHarness(browser); });
//   test.afterEach(async () => { await rooms.finish(); });

import { execFileSync, spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { chromium, expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { Manifest, ManifestParticipant, ManifestTrack } from "../../src/shared/protocol.js";
import { E2E_DATA_DIR } from "../../playwright.config.js";

/** Chromium flags that replace the camera, microphone and the screen picker with synthetic sources. */
export const FAKE_MEDIA_ARGS = [
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--auto-select-desktop-capture-source=Entire screen",
  "--autoplay-policy=no-user-gesture-required",
];

/**
 * Launch options shared by every browser this file starts: the installed Chrome with `E2E_BROWSER_CHANNEL`, and a visible window with
 * `E2E_HEADED=1` (on a computer with a screen and a graphics card the headed browser is the one that draws like a user's; headless Chrome
 * there may throttle timers, which falsifies a load measurement).
 */
export function launchOptions(args: readonly string[] = FAKE_MEDIA_ARGS): { channel: string | undefined; headless?: false; args: string[] } {
  return { channel: process.env.E2E_BROWSER_CHANNEL || undefined, ...(process.env.E2E_HEADED === "1" ? { headless: false as const } : {}), args: [...args] };
}

/**
 * The browser of a spec: attached with `E2E_CDP_URL` (it must have been started with FAKE_MEDIA_ARGS), else a Chromium launched
 * here, or an installed Chrome with `E2E_BROWSER_CHANNEL=chrome`.
 */
export function launchE2EBrowser(): Promise<Browser> {
  return process.env.E2E_CDP_URL
    ? chromium.connectOverCDP(process.env.E2E_CDP_URL)
    : chromium.launch(launchOptions());
}

/**
 * The 10 s sine tones that `launchQuietBrowser` and `launchNormalLevelBrowser` play as the microphone. Chrome's own fake microphone beeps
 * near full scale, which the level policy rightly calls clipping, so a participant who must count as "normal" needs a tone of speech level.
 */
export const QUIET_MIC_PEAK_DB = -40;
export const NORMAL_MIC_PEAK_DB = -12;

/** A browser of its own for a microphone tone (Chrome flags are per browser, not per context): attached over CDP when `cdpUrl` is set, else launched with a WAV that ffmpeg makes in `dir`. */
async function launchToneBrowser(dir: string, peakDb: number, cdpUrl: string | undefined): Promise<Browser> {
  if (cdpUrl) return chromium.connectOverCDP(cdpUrl);
  const wav = path.join(dir, `mic-${Math.abs(peakDb)}db.wav`);
  // `sine` has a peak of -18 dBFS
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=10:sample_rate=48000", "-af", `volume=${peakDb + 18}dB`, "-ac", "1", "-c:a", "pcm_s16le", wav]);
  return chromium.launch(launchOptions([...FAKE_MEDIA_ARGS, `--use-file-for-fake-audio-capture=${wav}`]));
}

/** A browser whose microphone the others hear quietly, a -40 dBFS tone (`E2E_QUIET_CDP_URL`: a Chrome with `--use-file-for-fake-audio-capture=<wav>`, see the README). The mic warning is about a voice: `launchQuietVoiceBrowser`. */
export const launchQuietBrowser = (dir: string): Promise<Browser> => launchToneBrowser(dir, QUIET_MIC_PEAK_DB, process.env.E2E_QUIET_CDP_URL);

/** A browser whose microphone has the level of speech (`E2E_NORMAL_CDP_URL`). */
export const launchNormalLevelBrowser = (dir: string): Promise<Browser> => launchToneBrowser(dir, NORMAL_MIC_PEAK_DB, process.env.E2E_NORMAL_CDP_URL);

/**
 * Voices for the mic warning (`quiet-mic.spec.ts`, `call-audio.spec.ts`): the synthesized sentence of `tests/smoke/polish.flac` as the
 * microphone, scaled to a peak. A tone is no voice: the call's noise suppression removes a steady sine, so only speech tells how the
 * warning treats a person talking. Peaks are of the raw microphone (no auto gain, as the recording is).
 */
export const LAPTOP_VOICE_PEAK_DB = -36; // a built-in laptop microphone at a normal distance: the call lifts it by about 30 dB
export const QUIET_VOICE_PEAK_DB = -52; // a voice far from the microphone or a microphone turned almost all the way down

/** The loudest sample of a file in dBFS (ffmpeg `volumedetect`). */
function filePeakDb(file: string): number {
  const report = spawnSync("ffmpeg", ["-v", "info", "-i", file, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr;
  const match = /max_volume: (-?[\d.]+) dB/.exec(report);
  if (!match) throw new Error(`no max_volume for ${file}: ${report.slice(-400)}`);
  return Number(match[1]);
}

/** A browser whose microphone plays the speech sample at `peakDb` (Chrome loops the file); attached over CDP when `cdpUrl` is set. */
async function launchVoiceBrowser(dir: string, peakDb: number, cdpUrl: string | undefined): Promise<Browser> {
  if (cdpUrl) return chromium.connectOverCDP(cdpUrl);
  const source = path.resolve("tests/smoke/polish.flac");
  const wav = path.join(dir, `voice-${Math.abs(peakDb)}db.wav`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", source, "-af", `aresample=48000,volume=${peakDb - filePeakDb(source)}dB`, "-ac", "1", "-c:a", "pcm_s16le", wav]);
  return chromium.launch(launchOptions([...FAKE_MEDIA_ARGS, `--use-file-for-fake-audio-capture=${wav}`]));
}

/** Speech at the level of a built-in laptop microphone (`E2E_LAPTOP_VOICE_CDP_URL`). */
export const launchLaptopVoiceBrowser = (dir: string): Promise<Browser> => launchVoiceBrowser(dir, LAPTOP_VOICE_PEAK_DB, process.env.E2E_LAPTOP_VOICE_CDP_URL);

/** Speech far too quiet for the recording (`E2E_QUIET_VOICE_CDP_URL`). */
export const launchQuietVoiceBrowser = (dir: string): Promise<Browser> => launchVoiceBrowser(dir, QUIET_VOICE_PEAK_DB, process.env.E2E_QUIET_VOICE_CDP_URL);

/** A microphone that delivers digital silence, like one muted in the system (`E2E_SILENT_CDP_URL`). */
export async function launchSilentMicBrowser(dir: string): Promise<Browser> {
  if (process.env.E2E_SILENT_CDP_URL) return chromium.connectOverCDP(process.env.E2E_SILENT_CDP_URL);
  const wav = path.join(dir, "silence.wav");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "10", "-c:a", "pcm_s16le", wav]);
  return chromium.launch(launchOptions([...FAKE_MEDIA_ARGS, `--use-file-for-fake-audio-capture=${wav}`]));
}

/**
 * A third browser whose fake camera is video noise (`--use-file-for-fake-video-capture`). Chrome's own test pattern is nearly static and
 * encodes to about 55 KB/s, below the upload policy's trickle rate (96 KiB/s), so it cannot show that a trickle holds a recording back;
 * noise encodes to about 170 KiB/s (measured). Attached with `E2E_BUSY_CDP_URL` (see the README), else launched here
 * with a Y4M that ffmpeg makes in `dir`.
 */
export async function launchBusyCameraBrowser(dir: string): Promise<Browser> {
  if (process.env.E2E_BUSY_CDP_URL) return chromium.connectOverCDP(process.env.E2E_BUSY_CDP_URL);
  const y4m = path.join(dir, "noisy-camera.y4m");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=320x240:r=15,noise=alls=100:allf=t+u", "-t", "4", "-pix_fmt", "yuv420p", y4m]);
  return chromium.launch(launchOptions([...FAKE_MEDIA_ARGS, `--use-file-for-fake-video-capture=${y4m}`]));
}

/** Deletes the collector's throw-away data directory, unless `E2E_KEEP_DATA` is set. */
export async function removeE2EData(): Promise<void> {
  if (!process.env.E2E_KEEP_DATA) await rm(E2E_DATA_DIR, { recursive: true, force: true });
}

export type Lang = "en" | "pl";

/** A browser context with one page of one person. */
export interface Seat {
  name: string;
  context: BrowserContext;
  page: Page;
}

export interface HostSeat extends Seat {
  invite: string;
  sessionId: string;
}

/**
 * What differs for one participant: the browser they run in, scripts that run in their pages before the app (see `keepMicCaptures`),
 * and the origin they reach the collector at (a `CuttableProxy` in front of it, see tcp-proxy.ts).
 */
export interface SeatOptions {
  browser?: Browser;
  init?: readonly (() => void)[];
  origin?: string;
}

/** The contexts of one test. Records a Playwright trace of each and keeps it (in the test's output folder) when the test fails. */
export class RoomHarness {
  private readonly contexts: BrowserContext[] = [];
  private readonly pageErrors: string[] = [];

  constructor(private readonly browser: Browser) {}

  /** Uncaught exceptions of the pages' scripts so far, "name: message"; a conversation that is dropped must not produce any. */
  get uncaughtErrors(): readonly string[] {
    return this.pageErrors;
  }

  /**
   * An isolated browser profile (its own storage, so its own participant) with the interface language fixed. `browser` is another
   * browser than the harness's (a participant whose Chrome flags differ, see `launchQuietBrowser`); `init` scripts run in every page
   * before the app does.
   */
  async newContext(lang: Lang = "en", options: SeatOptions = {}): Promise<BrowserContext> {
    const context = await (options.browser ?? this.browser).newContext({ baseURL: options.origin ?? baseURL(), viewport: { width: 1280, height: 1100 } });
    await context.addInitScript((value) => localStorage.setItem("syncrecord.lang", value), lang);
    if (process.env.E2E_SYNTH_MIC === "1") await context.addInitScript(synthMicScript);
    for (const script of options.init ?? []) await context.addInitScript(script);
    await context.tracing.start({ screenshots: true, snapshots: true });
    this.contexts.push(context);
    return context;
  }

  private async newSeat(name: string, lang: Lang, options: SeatOptions = {}): Promise<Seat> {
    const context = await this.newContext(lang, options);
    const page = await context.newPage();
    page.on("dialog", (dialog) => void dialog.accept());
    page.on("pageerror", (error) => this.pageErrors.push(`${name}: ${error.message}`));
    return { name, context, page };
  }

  /** The host creates a session on the home page; returns the invite link (already pointed at this run's collector) and the session id. */
  async createSession(hostName = "Hanna", lang: Lang = "en", options: SeatOptions = {}): Promise<HostSeat> {
    const seat = await this.newSeat(hostName, lang, options);
    await seat.page.goto("/");
    await seat.page.getByTestId("host-name").fill(hostName);
    await seat.page.getByTestId("create-session").click();
    await expect(seat.page.getByTestId("invite-link")).toHaveValue(/\/join\/[0-9a-f]{20}#/);
    const invite = (await seat.page.getByTestId("invite-link").inputValue()).replace(/^https?:\/\/[^/]+/, baseURL());
    const sessionId = /\/join\/([0-9a-f]+)#/.exec(invite)?.[1];
    if (!sessionId) throw new Error(`no session id in the invite link ${invite}`);
    return { ...seat, invite, sessionId };
  }

  /** A guest opens the invite link in a context of their own and submits the name; the answer (the room, or the refusal in `join-error`) is the caller's to check. */
  async tryJoin(invite: string, name: string, lang: Lang = "en", options: SeatOptions = {}): Promise<Seat> {
    const seat = await this.newSeat(name, lang, options);
    await seat.page.goto(options.origin ? invite.replace(/^https?:\/\/[^/]+/, options.origin) : invite);
    await seat.page.getByTestId("join-name").fill(name);
    await seat.page.getByTestId("join-submit").click();
    return seat;
  }

  /** A guest opens the invite link in a context of their own and joins under `name`. */
  async joinAsGuest(invite: string, name: string, lang: Lang = "en", options: SeatOptions = {}): Promise<Seat> {
    const seat = await this.tryJoin(invite, name, lang, options);
    await expect(seat.page.getByTestId("session-id")).toBeVisible();
    return seat;
  }

  /** N guests, one after another (a seat is taken per join, so the order is the order of the participant ids). */
  async joinGuests(invite: string, names: readonly string[], lang: Lang = "en"): Promise<Seat[]> {
    const seats: Seat[] = [];
    for (const name of names) seats.push(await this.joinAsGuest(invite, name, lang));
    return seats;
  }

  /** Stops the traces (kept only when the test did not pass) and closes the contexts. Call it in `afterEach`. */
  async finish(): Promise<void> {
    const info = test.info();
    const failed = info.status !== info.expectedStatus;
    await Promise.all(
      this.contexts.map(async (context, index) => {
        await context.tracing.stop(failed ? { path: info.outputPath(`trace-${index + 1}.zip`) } : undefined).catch(() => undefined);
        await context.close().catch(() => undefined);
      }),
    );
    this.contexts.length = 0;
  }
}

/**
 * `E2E_SYNTH_MIC=1`: the microphone is a 220 Hz tone made in the page (a WebAudio oscillator into a MediaStream destination); the camera stays Chrome's
 * fake camera. For a computer whose operating system blocks Chrome's fake microphone (macOS without a microphone grant: `getUserMedia({ audio })`
 * never answers, so the guest's join button stays disabled). Runs in every page before the app.
 */
function synthMicScript(): void {
  const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints): Promise<MediaStream> => {
    const stream = constraints?.video ? await real({ video: constraints.video }) : new MediaStream();
    if (constraints?.audio) {
      const context = new AudioContext({ sampleRate: 48_000 });
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const destination = context.createMediaStreamDestination();
      oscillator.frequency.value = 220;
      gain.gain.value = 0.2;
      oscillator.connect(gain).connect(destination);
      oscillator.start();
      for (const track of destination.stream.getAudioTracks()) stream.addTrack(track);
    }
    return stream;
  };
}

/**
 * What graphics the browser really uses, from `SystemInfo.getInfo` of the browser's own DevTools session: the renderer string
 * (`ANGLE (Apple, ANGLE Metal Renderer ...)` is a graphics card, `SwiftShader` or `llvmpipe` is the processor drawing), the GL
 * implementation and the browser version. Logged as one `GPU {json}` line, so a run proves which graphics it measured.
 */
export async function logGraphicsRenderer(browser: Browser): Promise<{ renderer: string; gl: string; devices: string[]; version: string }> {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const info = (await cdp.send("SystemInfo.getInfo" as never)) as unknown as {
      gpu: { devices?: { vendorString?: string; deviceString?: string }[]; auxAttributes?: { glRenderer?: string; glImplementationParts?: string } };
    };
    const found = {
      renderer: info.gpu.auxAttributes?.glRenderer ?? "unknown",
      gl: info.gpu.auxAttributes?.glImplementationParts ?? "unknown",
      devices: (info.gpu.devices ?? []).map((device) => `${device.vendorString ?? "?"} ${device.deviceString ?? "?"}`),
      version: browser.version(),
    };
    console.log("GPU " + JSON.stringify(found));
    return found;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

function baseURL(): string {
  return test.info().project.use.baseURL ?? "";
}

// ---- the recording setup, the conversation, the take ----

/**
 * Microphone allowed (the host's page asks for it; a guest's pre-join screen has done so already) and, with `headphones`, the optional
 * headphones toggle ticked (then the call may share the recorder's raw microphone): the setup says this device is ready to record.
 */
export async function prepareRecorder(page: Page, headphones = false): Promise<void> {
  await openSetup(page);
  const allow = page.getByTestId("allow-media");
  const mic = page.getByTestId("mic-select");
  await expect(allow.or(mic)).toBeVisible();
  await allow.click({ timeout: 2000 }).catch(() => undefined); // gone by itself when the browser had already granted access
  await expect(mic).toBeVisible();
  if (headphones) await page.getByTestId("hp-toggle").check();
  await expect(page.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
  await page.keyboard.press("Escape"); // the popover is done; it must not cover the stage
  await expect(page.getByTestId("device-setup")).toBeHidden();
}

/**
 * Shares the (fake) screen: the picker needs this click, which also starts a screen recorder when a take is running. Works while the
 * participant is in the conversation or recording (the setup checkbox "record my screen" does nothing before that; see the report).
 */
export async function shareScreen(page: Page): Promise<void> {
  await page.getByTestId("share-screen").click();
  await expect(page.getByTestId("stop-sharing")).toBeEnabled();
}

export type Panel = "people" | "recording";

/**
 * Opens a panel of the stage's drawer (people, recording): a click on its toolbar button, unless it is open already.
 * Returns the panel, whose content is only visible while it is open.
 */
export async function openPanel(page: Page, panel: Panel): Promise<Locator> {
  const body = page.getByTestId(`drawer-${panel}`);
  const button = page.getByTestId(`panel-${panel}`);
  await expect(button).toBeVisible();
  if (!(await body.isVisible())) await button.click();
  await expect(body).toBeVisible();
  return body;
}

/**
 * A page that was reloaded in the middle of a take records the rest of it by itself once its microphone is open. A browser that
 * remembers the permission opens it at once; one that does not shows the allow button of the devices popover, which this presses.
 */
export async function resumeRecordingAfterReload(page: Page, timeout = 60_000): Promise<void> {
  const badge = page.getByTestId("rec-badge");
  const setupButton = page.getByTestId("call-devices");
  const allow = page.getByTestId("allow-media");
  await expect
    .poll(
      async () => {
        if (await badge.isVisible()) return true;
        if (await setupButton.isVisible()) {
          if (!(await page.getByTestId("device-setup").isVisible())) await setupButton.click();
          if (await allow.isVisible()) await allow.click({ timeout: 2000 }).catch(() => undefined);
        }
        return false;
      },
      { timeout, intervals: [500], message: "the reloaded page records again" },
    )
    .toBe(true);
  await page.keyboard.press("Escape"); // the devices popover may be open: it must not cover the page
}

/**
 * Opens the devices popover of the toolbar (microphone and camera choice, level, headphones, what is still missing): a click on its
 * button, unless it is open already (it opens by itself once while something is missing). Returns the popover's content.
 */
export async function openSetup(page: Page): Promise<Locator> {
  const body = page.getByTestId("device-setup");
  const button = page.getByTestId("call-devices");
  await expect(button).toBeVisible();
  if (!(await body.isVisible())) await button.click();
  await expect(body).toBeVisible();
  return body;
}

/** Opens the "more" menu of the toolbar (the host's "End session" is in it) and returns it. */
export async function openMoreMenu(page: Page): Promise<Locator> {
  const menu = page.getByTestId("more-menu");
  if (!(await menu.isVisible())) await page.getByTestId("call-more").click();
  await expect(menu).toBeVisible();
  return menu;
}

/** Opens the list of the notice lane in the status island (it holds the notices that used to stack over the pictures) and returns it. */
export async function openNotices(page: Page, timeout = 5000): Promise<Locator> {
  const chip = page.getByTestId("notice-lane");
  await expect(chip).toBeVisible({ timeout });
  if ((await chip.getAttribute("aria-expanded")) !== "true") await chip.click();
  const list = page.getByTestId("notice-list");
  await expect(list).toBeVisible();
  return list;
}

/** Waits until the notice `testId` is up in the lane, opens the lane and returns the notice, visible. */
export async function expectNotice(page: Page, testId: string, timeout = 15_000): Promise<Locator> {
  const notice = page.getByTestId(testId);
  await expect(async () => {
    await openNotices(page, 1000);
    await expect(notice).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout });
  return notice;
}

/** The notice `testId` of the lane is not up: hidden by its owner, not only folded into a closed lane. */
export async function expectNoNotice(page: Page, testId: string, message?: string): Promise<void> {
  await expect(page.getByTestId(testId), message).toHaveJSProperty("hidden", true);
}

/** Opens the sound popover of the toolbar (microphone gain, listening volumes) and returns it. */
export async function openSoundMenu(page: Page): Promise<Locator> {
  const panel = page.getByTestId("call-audio");
  if (!(await panel.isVisible())) await page.getByTestId("call-audio-menu").click();
  await expect(panel).toBeVisible();
  return panel;
}

export const cameraTiles = (page: Page) => page.locator('[data-testid^="call-tile-camera-"]');

/**
 * Joins the conversation and waits until the leave button shows. A guest who came through the pre-join screen joins by itself: the
 * button is pressed only when it is still the one on the page.
 */
export async function joinCall(page: Page): Promise<void> {
  await expectConversationCard(page);
  const leave = page.getByTestId("call-leave");
  const join = page.getByTestId("call-join");
  // The devices popover opens by itself on a page that has no microphone yet (a reload); it covers the middle of the stage.
  if (await page.getByTestId("device-setup").isVisible()) await page.keyboard.press("Escape");
  // The join button stays disabled until the page has its devices and the session, which on a loaded computer takes longer than one click's timeout.
  // So it is pressed whenever it is enabled, and again while the page is still outside the call, until the leave button shows.
  const deadline = Date.now() + JOIN_TIMEOUT_MS;
  let presses = 0;
  while (!(await leave.isVisible())) {
    if (Date.now() > deadline) {
      const state = (await join.isVisible()) ? ((await join.isEnabled()) ? "enabled" : "disabled") : "not shown";
      throw new Error(`joinCall: the page did not join the call within ${JOIN_TIMEOUT_MS / 1000} s: the join button was ${state} after ${presses} press(es) and the leave button never showed`);
    }
    if ((await join.isVisible()) && (await join.isEnabled())) {
      presses += 1;
      await join.click({ timeout: 2000 }).catch(() => undefined); // gone by itself while we looked
    }
    await page.waitForTimeout(500);
  }
}

const JOIN_TIMEOUT_MS = 90_000;

/**
 * The conversation card shows its join button or, once the person is in, its leave button. A guest joins by itself, so which of the two
 * is on the page at a given moment is a matter of timing; both elements always exist, only one is visible.
 */
export async function expectConversationCard(page: Page, timeout = 20_000): Promise<void> {
  const join = page.getByTestId("call-join");
  const leave = page.getByTestId("call-leave");
  await expect.poll(async () => (await join.isVisible()) || (await leave.isVisible()), { timeout, message: "the conversation card shows join or leave" }).toBe(true);
}

/** Every page shows `count` camera tiles (own and remote) and the first one carries decoded video. */
export async function expectCallTiles(pages: readonly Page[], count: number): Promise<void> {
  for (const page of pages) {
    await expect(cameraTiles(page)).toHaveCount(count);
    await expect(cameraTiles(page).first()).toHaveAttribute("data-video", "true");
  }
}

/** Writes how long a take took to start (ms since `clickedAtMs`) to the test's annotations ("take start") and the console, so a run documents it. */
export function noteTakeStart(label: string, clickedAtMs: number): number {
  const elapsed = Date.now() - clickedAtMs;
  test.info().annotations.push({ type: "take start", description: `${label}: ${(elapsed / 1000).toFixed(1)} s` });
  console.log(`take start (${label}): ${elapsed} ms`);
  return elapsed;
}

/**
 * The host starts the take (their "Start take"); every page in `recording` shows the recording badge once its recorders run. Returns how long
 * the slowest page took, in ms (see `noteTakeStart`). Recording starts only this way: there is no per-person "Start recording" outside a take.
 */
export async function startTakeTimed(host: Page, recording: readonly Page[], label: string): Promise<number> {
  const clicked = Date.now();
  await host.getByTestId("start-take").click();
  let slowest = 0;
  for (const page of recording) {
    await expect(page.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 });
    slowest = Math.max(slowest, noteTakeStart(`${label}, ${page === host ? "host" : "guest"}`, clicked));
  }
  return slowest;
}

/** Every recording on this device has been uploaded completely (the rows of "Recordings on this device"). */
export async function expectUploadsComplete(page: Page): Promise<void> {
  await openPanel(page, "recording");
  const rows = page.locator('[data-testid^="local-"][data-complete]');
  await expect(rows.first()).toBeVisible();
  await expect(page.locator('[data-testid^="local-"][data-complete="false"]')).toHaveCount(0, { timeout: 90_000 });
}

/**
 * The host stops the take (everybody's recorders end with it) or, with `how: "ownRecording"`, only their own recording, so the others are
 * still recording when the session ends; then the session ends (see `endSession`). The page must accept dialogs (the confirmations).
 */
export async function stopTakeAndEndSession(host: Page, others: readonly Page[], how: "take" | "ownRecording" = "take"): Promise<void> {
  if (how === "ownRecording") await openPanel(host, "recording");
  await host.getByTestId(how === "take" ? "stop-take" : "stop-recording").click();
  await endSession(host, others);
}

/**
 * The host waits for their own uploads and ends the session; the other participants see the end and finish their uploads, and the
 * results list shows every track as received (none pending or failed). Nobody may be recording any more.
 */
export async function endSession(host: Page, others: readonly Page[]): Promise<void> {
  await expectUploadsComplete(host);
  await openMoreMenu(host);
  await host.getByTestId("end-session").click();
  await expect(host.getByTestId("finished-done")).toBeVisible({ timeout: 60_000 });
  for (const page of others) {
    await expect(page.getByTestId("session-ended")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("call-join")).toBeHidden();
    await expect(page.getByTestId("finished-done")).toBeVisible({ timeout: 60_000 });
  }
  const results = host.getByTestId("results");
  await expect(results.locator('[data-status="ok"]').first()).toBeVisible({ timeout: 90_000 });
  await expect(results.locator('[data-status="pending"], [data-status="receiving"], [data-status="failed"]')).toHaveCount(0, { timeout: 90_000 });
}

// ---- what the collector wrote ----

export const sessionDir = (sessionId: string): string => path.join(E2E_DATA_DIR, "session", sessionId);

export async function readManifest(sessionId: string): Promise<Manifest> {
  return JSON.parse(await readFile(path.join(sessionDir(sessionId), "manifest.json"), "utf8"));
}

export function participantByName(manifest: Manifest, displayName: string): ManifestParticipant {
  const found = manifest.participants.find((participant) => participant.displayName === displayName);
  if (!found) throw new Error(`no participant ${displayName} in the manifest: ${manifest.participants.map((participant) => participant.displayName).join(", ")}`);
  return found;
}

export const trackFile = (sessionId: string, participant: ManifestParticipant, track: ManifestTrack): string =>
  path.join(sessionDir(sessionId), participant.participantId, track.file ?? "missing");

export function durationSec(file: string): number {
  return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).toString());
}

/**
 * Loudest sample of a recorded audio track in dB: of the whole file, of its last `lastSeconds`, or of the window of `windowSeconds`
 * that starts `fromSeconds` into the file. A track that is not silent reaches above about -50 dB (the fake microphone beeps);
 * silence is -91 dB or the analysis finds nothing.
 */
export function maxVolumeDb(file: string, options: { lastSeconds?: number; fromSeconds?: number; windowSeconds?: number } = {}): number {
  const seek = options.lastSeconds ? ["-sseof", `-${options.lastSeconds}`] : options.fromSeconds === undefined ? [] : ["-ss", String(options.fromSeconds)];
  const length = options.windowSeconds === undefined ? [] : ["-t", String(options.windowSeconds)];
  const out = spawnSync("ffmpeg", ["-v", "info", ...seek, ...length, "-i", file, "-af", "volumedetect", "-f", "null", "-"]);
  const match = /max_volume: (-?[\d.]+) dB/.exec(out.stderr.toString());
  if (!match) throw new Error(`no volume in ${file}`);
  return Number(match[1]);
}

/**
 * Brightest pixel of any frame in the last four seconds of a recorded camera track. The fake camera is a dark picture with a bright
 * moving mark, so a live picture reaches far above 100 and a black one (what a disabled track delivers) stays at 16.
 */
export function brightestRecentPixel(file: string): number {
  return Math.max(0, ...recentFrameBrightness(file));
}

/** The brightest pixel of each frame in the last four seconds of a recorded camera track. */
export function recentFrameBrightness(file: string): number[] {
  const out = spawnSync("ffmpeg", ["-v", "quiet", "-sseof", "-4", "-i", file, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YHIGH:file=-", "-f", "null", "-"]);
  return [...out.stdout.toString().matchAll(/YHIGH=(\d+)/g)].map((match) => Number(match[1]));
}

export interface RecordedExpectation {
  /** Display names that must be in the manifest, each with the track kinds they recorded (sorted). */
  tracks: Record<string, readonly string[]>;
  /** Every track file lasts at least this long. */
  minDurationSec: number;
  /** By display name, the peak an audio file must exceed not to count as silent, for a voice that is quiet on purpose; else -50 dBFS. */
  audibleAboveDb?: Readonly<Record<string, number>>;
}

/**
 * The recorded outputs of a finished session are complete: every expected track is `ok`, long enough, the audio is not silent (also
 * in its last seconds, so a recording that went quiet halfway is caught) and the camera is not black. Returns the manifest.
 */
export async function expectRecordedTracks(sessionId: string, expected: RecordedExpectation): Promise<Manifest> {
  const manifest = await readManifest(sessionId);
  for (const [name, kinds] of Object.entries(expected.tracks)) {
    const participant = participantByName(manifest, name);
    expect(participant.tracks.map((track) => track.kind).sort(), `${name} tracks`).toEqual([...kinds].sort());
    for (const track of participant.tracks) {
      expect(track.status, `${name} ${track.kind}`).toBe("ok");
      const file = trackFile(sessionId, participant, track);
      expect(durationSec(file), `${file} duration`).toBeGreaterThan(expected.minDurationSec);
      if (track.kind === "audio") {
        const audibleDb = expected.audibleAboveDb?.[name] ?? -50;
        expect(maxVolumeDb(file), `${file} is not silent`).toBeGreaterThan(audibleDb);
        expect(maxVolumeDb(file, { lastSeconds: 4 }), `${file} is not silent at its end`).toBeGreaterThan(audibleDb);
      }
      if (track.kind === "camera") {
        const frames = recentFrameBrightness(file);
        expect(Math.max(0, ...frames), `${file} is not black (${frames.length} frames in its last 4 s, brightest pixel of each: ${frames.join(" ")})`).toBeGreaterThan(100);
      }
    }
  }
  return manifest;
}

// ---- who is who, and the collector's API as one participant ----

/** The participant id the collector gives the `joinNumber`-th person to join (the host is 1) when their name is `name` (one ASCII word). */
export const pidOf = (joinNumber: number, name: string): string => `p${joinNumber}-${name.toLowerCase()}`;

export interface Credentials {
  participantId: string;
  participantToken: string;
  host: boolean;
  name: string;
}

/** What the page keeps in its localStorage for the session: the participant's own token, exactly as the app itself would send it. */
export async function credentialsOf(page: Page, sessionId: string): Promise<Credentials> {
  const raw = await page.evaluate((id) => localStorage.getItem(`syncrecord.session.${id}`), sessionId);
  if (!raw) throw new Error(`the page has no credentials for session ${sessionId}`);
  return JSON.parse(raw) as Credentials;
}

export interface CollectorAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** One request to the collector with a participant's token (a token that was saved earlier is the point of some tests: it may be stale). */
export async function collectorCall(token: string, sessionId: string, method: "GET" | "POST" | "PATCH", route: string, body: unknown = undefined): Promise<CollectorAnswer> {
  const response = await fetch(`${baseURL()}/api/sessions/${sessionId}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** The host's manifest as the collector has it right now (a running session included). */
export async function liveManifest(host: Page, sessionId: string): Promise<Manifest> {
  const { participantToken } = await credentialsOf(host, sessionId);
  const answer = await collectorCall(participantToken, sessionId, "GET", "/manifest");
  if (answer.status !== 200) throw new Error(`manifest: ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body as unknown as Manifest;
}

// ---- takes ----

/** The host presses "Start take"; resolves when the button turned into "Stop take". Returns the wall clock of the click (ms). */
export async function startTake(host: Page): Promise<number> {
  const clicked = Date.now();
  await host.getByTestId("start-take").click();
  await expect(host.getByTestId("stop-take")).toBeVisible();
  return clicked;
}

/** The host presses "Stop take" (the confirmation is accepted by the harness); resolves when the host can start the next one. */
export async function stopTake(host: Page): Promise<void> {
  await host.getByTestId("stop-take").click();
  await expect(host.getByTestId("start-take")).toBeVisible();
}

/** Every page shows its own recording badge (take starts under load take seconds, so the wait is long). */
export async function expectRecording(pages: readonly Page[]): Promise<void> {
  for (const page of pages) await expect(page.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 });
}

/**
 * After a take stopped: nobody records, nobody sees a "finished" screen or the end of the session, the devices button is back, the
 * conversation is still connected with `members` camera tiles each.
 */
export async function expectBackInConversation(pages: readonly Page[], members: number): Promise<void> {
  for (const page of pages) {
    await expect(page.getByTestId("rec-badge")).toBeHidden({ timeout: 30_000 });
    await expect(page.getByTestId("call-devices")).toBeVisible();
    await expect(page.getByTestId("finished-done")).toHaveCount(0);
    await expect(page.getByTestId("session-ended")).toHaveCount(0);
    await expect(page.getByTestId("call-leave")).toBeVisible();
    await expect(cameraTiles(page)).toHaveCount(members);
  }
}

// ---- media that flows ----

/**
 * Every picture in the call grid advances by at least `frames` frames within the timeout. The grid is scrolled into view first: the
 * call only subscribes to the pictures that are on screen (adaptive stream), so a page that an earlier click scrolled past the grid
 * (the Stop button is far below it) gets no frames of the others by design.
 */
export async function expectVideoFlowing(page: Page, frames = 15): Promise<void> {
  await page.getByTestId("call-grid").scrollIntoViewIfNeeded();
  const counts = () =>
    page
      .getByTestId("call-grid")
      .locator("video")
      .evaluateAll((videos) => videos.filter((video) => (video as HTMLVideoElement).srcObject).map((video) => (video as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames));
  const before = await counts();
  expect(before.length, "pictures in the grid").toBeGreaterThan(0);
  await expect
    .poll(async () => {
      const now = await counts();
      return now.length === before.length && now.every((count, index) => count >= (before[index] ?? 0) + frames);
    })
    .toBe(true);
}

/**
 * Loudest sample (dBFS) of what the page plays from the other participants over `ms`; -200 when it plays nothing. The audio
 * elements are the call's own (one per remote microphone), so this is the sound a person would hear.
 */
export function remoteAudioPeakDb(page: Page, ms = 3000): Promise<number> {
  return page.evaluate(async (duration) => {
    const streams = [...document.querySelectorAll("audio")].map((element) => element.srcObject).filter((source): source is MediaStream => source instanceof MediaStream);
    if (streams.length === 0) return -200;
    const context = new AudioContext();
    await context.resume();
    const probes = streams.map((stream) => {
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      return { analyser, data: new Float32Array(analyser.fftSize) };
    });
    let peak = 0;
    const end = performance.now() + duration;
    while (performance.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      for (const probe of probes) {
        probe.analyser.getFloatTimeDomainData(probe.data);
        for (const value of probe.data) peak = Math.max(peak, Math.abs(value));
      }
    }
    await context.close();
    return peak > 0 ? 20 * Math.log10(peak) : -200;
  }, ms);
}

/**
 * The page plays sound from the others (a few seconds' window each time: the fake microphone beeps, and a device re-opened after a take
 * is silent for a moment). A failure says what the page's audio elements hold.
 */
export async function expectHearing(page: Page, what: string): Promise<void> {
  try {
    await expect.poll(() => remoteAudioPeakDb(page, 2000), { message: what, timeout: 30_000 }).toBeGreaterThan(-50);
  } catch (error) {
    const elements = await page.evaluate(() =>
      [...document.querySelectorAll("audio")].map((element) => ({
        paused: element.paused,
        tracks: (element.srcObject instanceof MediaStream ? element.srcObject.getAudioTracks() : []).map((track) => ({ readyState: track.readyState, muted: track.muted, enabled: track.enabled })),
      })),
    );
    throw new Error(`${what}: audio elements ${JSON.stringify(elements)}`, { cause: error });
  }
}

// ---- init scripts that count what the app asks the browser for (pass them in SeatOptions.init) ----

type Counted = { __displayCaptures?: number; __mics?: MediaStreamTrack[] };

/** Counts the calls of `getDisplayMedia` (every one is a picker the person has to answer). Read with `displayCaptureCount`. */
export function countDisplayCaptures(): void {
  const counted = window as unknown as Counted;
  counted.__displayCaptures = 0;
  const original = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getDisplayMedia = (options) => {
    counted.__displayCaptures = (counted.__displayCaptures ?? 0) + 1;
    return original(options);
  };
}

export const displayCaptureCount = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as Counted).__displayCaptures ?? 0);

/** Keeps every microphone track the app opens, to tell the raw capture of the recording from the processed one of the call. Read with `liveMicCaptures`. */
export function keepMicCaptures(): void {
  const counted = window as unknown as Counted;
  counted.__mics = [];
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const stream = await original(constraints);
    counted.__mics?.push(...stream.getAudioTracks());
    return stream;
  };
}

export interface MicCapture {
  echoCancellation: boolean | string | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
}

/** The settings the browser reports for each microphone capture of the page that is still live. */
export const liveMicCaptures = (page: Page): Promise<MicCapture[]> =>
  page.evaluate(() =>
    ((window as unknown as Counted).__mics ?? [])
      .filter((track) => track.readyState === "live")
      .map((track) => {
        const settings = track.getSettings();
        return { echoCancellation: settings.echoCancellation ?? null, noiseSuppression: settings.noiseSuppression ?? null, autoGainControl: settings.autoGainControl ?? null };
      }),
  );

/** Makes the browser look like one that has no origin private file system (Safari of the time, Firefox, a phone): it cannot record, only talk. */
export function removeOpfs(): void {
  delete (StorageManager.prototype as { getDirectory?: unknown }).getDirectory;
}

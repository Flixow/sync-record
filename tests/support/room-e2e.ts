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
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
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
 * The browser of a spec: attached with `E2E_CDP_URL` (it must have been started with FAKE_MEDIA_ARGS), else a Chromium launched
 * here, or an installed Chrome with `E2E_BROWSER_CHANNEL=chrome`.
 */
export function launchE2EBrowser(): Promise<Browser> {
  return process.env.E2E_CDP_URL
    ? chromium.connectOverCDP(process.env.E2E_CDP_URL)
    : chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined, args: FAKE_MEDIA_ARGS });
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

/** The contexts of one test. Records a Playwright trace of each and keeps it (in the test's output folder) when the test fails. */
export class RoomHarness {
  private readonly contexts: BrowserContext[] = [];
  private readonly pageErrors: string[] = [];

  constructor(private readonly browser: Browser) {}

  /** Uncaught exceptions of the pages' scripts so far, "name: message"; a conversation that is dropped must not produce any. */
  get uncaughtErrors(): readonly string[] {
    return this.pageErrors;
  }

  /** An isolated browser profile (its own storage, so its own participant) with the interface language fixed. */
  async newContext(lang: Lang = "en"): Promise<BrowserContext> {
    const context = await this.browser.newContext({ baseURL: baseURL(), viewport: { width: 1280, height: 1100 } });
    await context.addInitScript((value) => localStorage.setItem("syncrecord.lang", value), lang);
    await context.tracing.start({ screenshots: true, snapshots: true });
    this.contexts.push(context);
    return context;
  }

  private async newSeat(name: string, lang: Lang): Promise<Seat> {
    const context = await this.newContext(lang);
    const page = await context.newPage();
    page.on("dialog", (dialog) => void dialog.accept());
    page.on("pageerror", (error) => this.pageErrors.push(`${name}: ${error.message}`));
    return { name, context, page };
  }

  /** The host creates a session on the home page; returns the invite link (already pointed at this run's collector) and the session id. */
  async createSession(hostName = "Hanna", lang: Lang = "en"): Promise<HostSeat> {
    const seat = await this.newSeat(hostName, lang);
    await seat.page.goto("/");
    await seat.page.getByTestId("host-name").fill(hostName);
    await seat.page.getByTestId("create-session").click();
    await expect(seat.page.getByTestId("invite-link")).toHaveValue(/\/join\/[0-9a-f]{20}#/);
    const invite = (await seat.page.getByTestId("invite-link").inputValue()).replace(/^https?:\/\/[^/]+/, baseURL());
    const sessionId = /\/join\/([0-9a-f]+)#/.exec(invite)?.[1];
    if (!sessionId) throw new Error(`no session id in the invite link ${invite}`);
    return { ...seat, invite, sessionId };
  }

  /** A guest opens the invite link in a context of their own and joins under `name`. */
  async joinAsGuest(invite: string, name: string, lang: Lang = "en"): Promise<Seat> {
    const seat = await this.newSeat(name, lang);
    await seat.page.goto(invite);
    await seat.page.getByTestId("join-name").fill(name);
    await seat.page.getByTestId("join-submit").click();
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

function baseURL(): string {
  return test.info().project.use.baseURL ?? "";
}

// ---- the recording setup, the conversation, the take ----

/** Microphone allowed, headphones step skipped, consent given: the setup says this device is ready to record. */
export async function prepareRecorder(page: Page): Promise<void> {
  const allow = page.getByTestId("allow-media");
  const mic = page.getByTestId("mic-select");
  await expect(allow.or(mic)).toBeVisible();
  await allow.click({ timeout: 2000 }).catch(() => undefined); // gone by itself when the browser had already granted access
  await expect(mic).toBeVisible();
  await page.getByTestId("hp-skip").click();
  await page.getByTestId("consent").check();
  await expect(page.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
}

/**
 * Shares the (fake) screen: the picker needs this click, which also starts a screen recorder when a take is running. Works while the
 * participant is in the conversation or recording (the setup checkbox "record my screen" does nothing before that; see the report).
 */
export async function shareScreen(page: Page): Promise<void> {
  await page.getByTestId("share-screen").click();
  await expect(page.getByTestId("stop-sharing")).toBeEnabled();
}

export const cameraTiles = (page: Page) => page.locator('[data-testid^="call-tile-camera-"]');

/** Joins the conversation and waits until the leave button shows. */
export async function joinCall(page: Page): Promise<void> {
  await page.getByTestId("call-join").click();
  await expect(page.getByTestId("call-leave")).toBeVisible();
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
export async function startTake(host: Page, recording: readonly Page[], label: string): Promise<number> {
  const clicked = Date.now();
  await host.getByTestId("start-take").click();
  let slowest = 0;
  for (const page of recording) {
    await expect(page.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 });
    slowest = Math.max(slowest, noteTakeStart(`${label}, ${page === host ? "host" : "guest"}`, clicked));
  }
  return slowest;
}

/** A person who joined a take that is already running: the banner's own "Start recording" puts them into it. */
export async function joinRunningTake(page: Page, label: string): Promise<number> {
  const clicked = Date.now();
  await page.getByTestId("take-banner-start").click();
  await expect(page.getByTestId("rec-badge")).toBeVisible({ timeout: 60_000 });
  return noteTakeStart(label, clicked);
}

/** Every recording on this device has been uploaded completely (the rows of "Recordings on this device"). */
export async function expectUploadsComplete(page: Page): Promise<void> {
  const rows = page.locator('[data-testid^="local-"][data-complete]');
  await expect(rows.first()).toBeVisible();
  await expect(page.locator('[data-testid^="local-"][data-complete="false"]')).toHaveCount(0, { timeout: 90_000 });
}

/**
 * The host stops the take (everybody's recorders end with it) or, with `how: "ownRecording"`, only their own recording, so the others are
 * still recording when the session ends. Then they wait for their uploads and end the session; the other participants see the end and finish
 * their uploads, and the results list shows every track as received (none pending or failed). The page must accept dialogs (the confirmations).
 */
export async function stopTakeAndEndSession(host: Page, others: readonly Page[], how: "take" | "ownRecording" = "take"): Promise<void> {
  await host.getByTestId(how === "take" ? "stop-take" : "stop-recording").click();
  await expectUploadsComplete(host);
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
 * Loudest sample of a recorded audio track in dB, of the whole file or of its last `lastSeconds`. A track that is not silent
 * reaches above about -50 dB (the fake microphone beeps); silence is -91 dB or the analysis finds nothing.
 */
export function maxVolumeDb(file: string, options: { lastSeconds?: number } = {}): number {
  const seek = options.lastSeconds ? ["-sseof", `-${options.lastSeconds}`] : [];
  const out = spawnSync("ffmpeg", ["-v", "info", ...seek, "-i", file, "-af", "volumedetect", "-f", "null", "-"]);
  const match = /max_volume: (-?[\d.]+) dB/.exec(out.stderr.toString());
  if (!match) throw new Error(`no volume in ${file}`);
  return Number(match[1]);
}

/**
 * Brightest pixel of any frame in the last four seconds of a recorded camera track. The fake camera is a dark picture with a bright
 * moving mark, so a live picture reaches far above 100 and a black one (what a disabled track delivers) stays at 16.
 */
export function brightestRecentPixel(file: string): number {
  const out = spawnSync("ffmpeg", ["-v", "quiet", "-sseof", "-4", "-i", file, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YHIGH:file=-", "-f", "null", "-"]);
  const values = [...out.stdout.toString().matchAll(/YHIGH=(\d+)/g)].map((match) => Number(match[1]));
  return Math.max(0, ...values);
}

export interface RecordedExpectation {
  /** Display names that must be in the manifest, each with the track kinds they recorded (sorted). */
  tracks: Record<string, readonly string[]>;
  /** Every track file lasts at least this long. */
  minDurationSec: number;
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
        expect(maxVolumeDb(file), `${file} is not silent`).toBeGreaterThan(-50);
        expect(maxVolumeDb(file, { lastSeconds: 4 }), `${file} is not silent at its end`).toBeGreaterThan(-50);
      }
      if (track.kind === "camera") expect(brightestRecentPixel(file), `${file} is not black`).toBeGreaterThan(100);
    }
  }
  return manifest;
}

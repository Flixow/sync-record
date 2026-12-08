import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { E2E_DATA_DIR } from "../../playwright.config.js";
import { prepareEpisode } from "../support/project-page.js";
import { RoomHarness, launchE2EBrowser, openPanel, openSetup, resumeRecordingAfterReload, startTakeTimed, stopTakeAndEndSession } from "../support/room-e2e.js";

interface ManifestTrack {
  kind: string;
  segment: number;
  file: string | null;
  mime: string;
  status: string;
  endReason: string | null;
  durationSec: number | null;
  startClientMs: number;
  startServerMsEstimated: number;
  bytesReceived: number;
  clock: { offsetMs: number; uncertaintyMs: number | null; samples: unknown[] };
  markers: { kind: string }[];
}
interface Manifest {
  schemaVersion: number;
  sessionId: string;
  participants: { participantId: string; displayName: string; host: boolean; consent: { version: string } | null; tracks: ManifestTrack[] }[];
}

let browser: Browser;
let rooms: RoomHarness;

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

test.afterAll(async () => {
  await browser?.close();
  // the collector is still running and may create a file in the directory while it is being emptied (ENOTEMPTY): remove again a few times
  await rm(E2E_DATA_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const ffprobe = (file: string): { duration: number; codecs: string[] } => {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_name", "-of", "json", file]).toString();
  const parsed = JSON.parse(out) as { format: { duration: string }; streams: { codec_name: string }[] };
  return { duration: Number(parsed.format.duration), codecs: parsed.streams.map((s) => s.codec_name) };
};

/** True when a Cues element sits before the first Cluster, which is what makes a WebM seekable without scanning. */
async function cuesBeforeClusters(file: string): Promise<boolean> {
  const head = (await readFile(file)).subarray(0, 512 * 1024);
  const cues = head.indexOf(Buffer.from("1c53bb6b", "hex"));
  const cluster = head.indexOf(Buffer.from("1f43b675", "hex"));
  return cues !== -1 && cluster !== -1 && cues < cluster;
}

async function setUp(page: Page): Promise<void> {
  await openSetup(page);
  // Either the permission button shows up, or the browser already granted access and the devices are listed.
  const allow = page.getByTestId("allow-media");
  const mic = page.getByTestId("mic-select");
  await expect(allow.or(mic)).toBeVisible();
  // The button disappears by itself when the browser had already granted access.
  await allow.click({ timeout: 2000 }).catch(() => undefined);
  await expect(mic).toBeVisible();
  // The microphone is all a device needs: no consent step, no headphones question.
  await expect(page.getByTestId("prepare-status")).toHaveAttribute("data-ready", "true");
  for (const gone of ["consent", "hp-confirm", "hp-skip"]) await expect(page.getByTestId(gone)).toHaveCount(0);
}

const newParticipantContext = (): Promise<BrowserContext> => rooms.newContext();

test("two participants record, one tab is killed and resumes, the collector outputs remuxed tracks and a manifest", async () => {
  const baseURL = test.info().project.use.baseURL ?? "";
  const hostContext = await newParticipantContext();
  const guestContext = await newParticipantContext();
  const dialogs = (page: Page) => page.on("dialog", (dialog) => void dialog.accept());

  // ---- host creates the session and shares the invite link ----
  let host = await hostContext.newPage();
  dialogs(host);
  await host.goto("/");
  await host.getByTestId("host-name").fill("Hanna");
  await host.getByTestId("create-session").click();
  await expect(host.getByTestId("session-id")).toBeVisible();
  await openPanel(host, "people"); // the invite link and the roster are in the people panel
  await expect(host.getByTestId("invite-link")).toHaveValue(/\/join\/[0-9a-f]{20}#/);
  await expect(host.getByTestId("invite-until")).toContainText(/Works until/); // the link says when it stops working
  const invite = await host.getByTestId("invite-link").inputValue();
  const sessionId = /\/join\/([0-9a-f]+)#/.exec(invite)?.[1] ?? "";

  // ---- guest joins through the invite link ----
  const guest = await guestContext.newPage();
  dialogs(guest);
  await guest.goto(invite.replace(/^https?:\/\/[^/]+/, baseURL));
  await guest.getByTestId("join-name").fill("Bartek");
  await guest.getByTestId("join-submit").click();
  await expect(guest.getByTestId("session-id")).toBeVisible();
  await expect(guest).not.toHaveURL(/#/); // the invite token is removed from the address bar

  // ---- both set up; nothing records before the click ----
  await setUp(host);
  await setUp(guest);
  await openPanel(host, "people");
  await expect(host.getByTestId("roster")).toContainText("Bartek");
  await expect(host.getByTestId("roster")).not.toContainText("recording");

  const sharesAtStart = process.env.E2E_SCREEN !== "0";
  // there is no per-person "Start recording" outside a take: recording starts with the host's take
  await expect(host.getByTestId("start-recording")).toHaveCount(0);
  await expect(guest.getByTestId("start-recording")).toHaveCount(0);
  await startTakeTimed(host, [host, guest], "no conversation joined");
  // the screen picker needs the guest's own click: the share starts a screen recorder of the running take
  if (sharesAtStart) await guest.getByTestId("share-screen").click();
  await expect(host.getByTestId("clap-prompt")).toBeVisible();

  // a highlight flagged with the M key lands in the manifest of the host's tracks
  await host.keyboard.press("m");
  await openPanel(host, "recording");
  await expect(host.getByTestId("highlight-note")).toContainText(/1 so far/);

  // everybody sees who is recording
  await openPanel(guest, "people");
  await expect(guest.getByTestId("roster")).toContainText("Hanna");
  await expect(guest.locator('[data-state="recording"]')).toHaveCount(2);

  // upload is running in the background while recording
  await openPanel(guest, "recording");
  await expect(host.getByTestId("track-audio")).toHaveAttribute("data-upload", /uploading|waiting/);
  await host.waitForTimeout(6000);

  // ---- the guest stops sharing the screen and shares again: a second screen track, the take goes on ----
  if (sharesAtStart) {
    await expect(guest.getByTestId("stop-sharing")).toBeEnabled(); // one toggle: while sharing it is the "stop" button
    await expect(guest.getByTestId("share-screen")).toHaveCount(0);
    await guest.getByTestId("stop-sharing").click();
    await expect(guest.getByTestId("share-screen")).toBeEnabled();
    await expect(guest.getByTestId("stop-sharing")).toHaveCount(0);
    await expect(guest.getByTestId("rec-badge")).toBeVisible(); // stopping the screen does not end the take
    await expect(guest.getByTestId("track-audio")).toHaveAttribute("data-upload", /uploading|waiting/);
  }
  await guest.getByTestId("share-screen").click();
  await expect(guest.getByTestId("stop-sharing")).toBeEnabled();
  await expect(guest.getByTestId("share-screen")).toHaveCount(0);
  await expect(guest.locator('[data-testid="track-screen"]')).toHaveCount(sharesAtStart ? 2 : 1);

  // ---- the guest loses the network for a while: uploads retry, then resume where they stopped ----
  await guestContext.setOffline(true);
  await expect(guest.getByTestId("track-audio")).toHaveAttribute("data-upload", "retrying", { timeout: 30_000 });
  await guestContext.setOffline(false);
  await expect(guest.getByTestId("track-audio")).toHaveAttribute("data-upload", /uploading|waiting/, { timeout: 60_000 });

  // ---- the host renderer crashes mid-recording (not a clean close) ----
  const crashed = new Promise<void>((resolve) => host.once("crash", () => resolve()));
  await host.goto("chrome://crash").catch(() => undefined); // kills the renderer process: no unload handlers, no final flush
  await Promise.race([crashed, host.waitForTimeout(5000)]);
  await host.close().catch(() => undefined);
  await guest.waitForTimeout(2000);
  await openPanel(guest, "people");
  await expect(guest.locator('[data-state="recording"]')).toHaveCount(2); // the roster still shows it, flagged as lost
  await expect(guest.getByTestId("roster")).toContainText(/connection lost/i);

  // ---- rejoin: the unfinished recordings are found in OPFS and upload resumes ----
  host = await hostContext.newPage();
  dialogs(host);
  await host.goto(`/join/${sessionId}`);
  // The microphone is allowed already, so the host records the rest of the running take by itself (a second segment) ...
  await resumeRecordingAfterReload(host);
  // ... while the unfinished recordings of the crashed page are found in OPFS and upload (the first row of each kind is the old one;
  // the "recovered" banner may already be gone: it hides itself once the uploads are complete)
  await openPanel(host, "recording");
  await expect(host.getByTestId("local-audio").first()).toHaveAttribute("data-complete", "true", { timeout: 60_000 });
  await expect(host.getByTestId("local-camera").first()).toHaveAttribute("data-complete", "true", { timeout: 60_000 });
  // once uploaded, the recording leaves the browser storage (S-1139): its row stays, nothing of it is stored here and there is nothing to download
  await expect(host.getByTestId("local-audio").first()).toHaveAttribute("data-local-bytes", "0");
  await expect(host.getByTestId("local-camera").first()).toHaveAttribute("data-local-bytes", "0");
  await expect(host.getByTestId("download-audio").first()).toBeHidden();
  await expect(host.getByTestId("delete-audio").first()).toBeVisible();
  await host.waitForTimeout(3000);

  // ---- the host stops their own recording and ends the session while the guest is still recording ----
  await stopTakeAndEndSession(host, [guest], "ownRecording");

  // ---- what the collector wrote ----
  const sessionDir = path.join(E2E_DATA_DIR, "session", sessionId);
  const manifest = JSON.parse(await readFile(path.join(sessionDir, "manifest.json"), "utf8")) as Manifest;
  expect(manifest.schemaVersion).toBe(1);
  expect(manifest.sessionId).toBe(sessionId);
  expect(manifest.participants.map((p) => p.displayName)).toEqual(["Hanna", "Bartek"]);
  expect(manifest.participants.every((p) => p.consent?.version === "2026-12-link-notice")).toBe(true); // the recording basis is the link notice

  const hostEntry = manifest.participants[0];
  const guestEntry = manifest.participants[1];
  if (!hostEntry || !guestEntry) throw new Error("participants missing");

  // host: the segment of the killed tab and the late start after the crash are separate segments of each kind
  const hostAudio = hostEntry.tracks.filter((track) => track.kind === "audio");
  expect(hostAudio.map((track) => track.segment)).toEqual([1, 2]);
  expect(hostAudio[0]?.endReason).toBe("crash");
  expect(hostAudio[0]?.markers.some((marker) => marker.kind === "highlight")).toBe(true);
  expect(hostAudio[1]?.endReason).toBe("stopped");
  // the guest was still recording when the host ended the session
  // (ending the session ends the running take, so a guest's recorder stops with the take or with the session, whichever event reaches the page first)
  const endedWithSession = /^(takeStopped|sessionEnded)$/;
  expect(guestEntry.tracks.find((track) => track.kind === "audio")?.endReason).toMatch(endedWithSession);
  expect(hostEntry.tracks.some((track) => track.kind === "camera" && track.segment === 2)).toBe(true);

  for (const participant of manifest.participants) {
    for (const track of participant.tracks) {
      expect(track.status, `${participant.displayName} ${track.kind}`).toBe("ok");
      // H.264 (Chrome with a hardware or OpenH264 encoder) is kept in Matroska, VP8 (a Chromium without H.264) and Opus in WebM
      const h264 = /avc1/.test(track.mime);
      expect(track.file).toMatch(h264 ? /^(camera|screen)(-\d+)?\.mkv$/ : /^(audio|camera|screen)(-\d+)?\.webm$/);
      expect(track.bytesReceived).toBeGreaterThan(0);
      expect(track.clock.samples.length).toBeGreaterThan(0);
      // the start beep is played once, when the take starts: a share is started by its own click, after that, and never heard it
      if (track.kind !== "screen") expect(track.markers.some((marker) => marker.kind === "start-beep")).toBe(true);
      // Both browsers run on this machine as the collector does, so the handshake must find almost no offset.
      expect(Math.abs(track.clock.offsetMs)).toBeLessThan(1000);
      expect(track.clock.uncertaintyMs ?? Infinity).toBeLessThan(250);
      expect(Math.abs(track.startServerMsEstimated - Date.now())).toBeLessThan(10 * 60_000);

      const file = path.join(sessionDir, participant.participantId, track.file ?? "missing");
      const probe = ffprobe(file);
      expect(probe.duration, file).toBeGreaterThan(1.5);
      expect(probe.codecs).toContain(track.kind === "audio" ? "opus" : h264 ? "h264" : "vp8");
      expect(await cuesBeforeClusters(file), `${file} has Cues before the first Cluster`).toBe(true);
      // seeking into the middle decodes: a file without an index would fail or restart
      execFileSync("ffmpeg", ["-v", "error", "-ss", String(Math.max(0.5, probe.duration / 2)), "-i", file, "-t", "0.5", "-f", "null", "-"]);
    }
  }
  // The guest also shared a (fake) screen, stopped and shared again: every share is a separate screen track.
  const guestScreens = guestEntry.tracks.filter((track) => track.kind === "screen");
  expect(guestEntry.tracks.map((track) => track.kind).sort()).toEqual(sharesAtStart ? ["audio", "camera", "screen", "screen"] : ["audio", "camera", "screen"]);
  expect(guestScreens.map((track) => track.segment)).toEqual(sharesAtStart ? [1, 2] : [1]);
  if (sharesAtStart) expect(guestScreens[0]?.endReason).toBe("stopped");
  expect(guestScreens[guestScreens.length - 1]?.endReason).toMatch(endedWithSession);

  // Both participants started within a plausible window of each other on the server clock.
  const starts = [hostAudio[0], guestEntry.tracks.find((track) => track.kind === "audio")].map((track) => track?.startServerMsEstimated ?? 0);
  expect(Math.abs((starts[0] ?? 0) - (starts[1] ?? 0))).toBeLessThan(15_000);

  // ---- post-production: media preparation, transcript (stand-in engine) and subtitle exports ----
  await host.getByTestId("open-project").click();
  await expect(host).toHaveURL(/\/project\//);
  // The project does not exist yet: the page offers to create it once its state has loaded (click waits for the button).
  await host.getByTestId("pj-create").click();
  await prepareEpisode(host, { timeout: 180_000 });
  await expect(host.getByTestId("pj-transcript")).toContainText("Hello, world.");
  await expect(host.getByTestId("pj-highlight")).toHaveCount(1); // the M press of the host
  await host.getByTestId("pj-search").fill("world");
  await expect(host.getByTestId("pj-search-count")).toContainText(/found/);
  const srt = await host.evaluate(async (href) => (await fetch(href)).text(), (await host.getByTestId("pj-export-srt").getAttribute("href")) ?? "");
  expect(srt).toMatch(/^1\n\d\d:\d\d:\d\d,\d{3} --> /);

  await mkdir(path.join(sessionDir), { recursive: true });
  await hostContext.close();
  await guestContext.close();
});

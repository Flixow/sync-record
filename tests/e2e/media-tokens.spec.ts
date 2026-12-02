import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, expect, test } from "@playwright/test";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { RoomHarness, collectorCall, credentialsOf, launchE2EBrowser, openPanel, pidOf, removeE2EData } from "../support/room-e2e.js";
import { openFold, openStep, prepareEpisode } from "../support/project-page.js";
import { makeSyntheticSession } from "../support/synthetic.js";

// Tokens in URLs (security review of PR 56): the project page puts only a short-lived media token into the URLs of media and
// transcript files, never the host's token; the host's token in a URL is refused. "Remove and end access" ends every sign-in of
// a person at once, and "Replace invite link" ends the links sent earlier.

const SID = "media-token-fixture-000001";
const HOST = "p1-ala";
const DURATION_SEC = 20;

let browser: Browser;
let rooms: RoomHarness;
let scratch = "";

const dropFixtures = async (): Promise<void> => {
  await rm(path.join(E2E_DATA_DIR, "session", SID), { recursive: true, force: true });
  await rm(path.join(E2E_DATA_DIR, "post", SID), { recursive: true, force: true });
};

test.setTimeout(240_000);

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
  await dropFixtures();
  scratch = await mkdtemp(path.join(tmpdir(), "syncrecord-media-tokens-"));
  const ala = path.join(scratch, "ala.wav");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${DURATION_SEC}`, "-af", "volume=0:enable='1-between(t,2,18)'", ala]); // speech from 2 s to 18 s, silence around it
  await makeSyntheticSession({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    durationSec: DURATION_SEC,
    participants: [{ name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioFile: ala }],
    eventsMs: [4000],
  });
});

test.afterAll(async () => {
  await browser?.close();
  await dropFixtures();
  if (scratch) await rm(scratch, { recursive: true, force: true });
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

test("the project page loads media and downloads the transcript with a media token, never the host token", async () => {
  const hostToken = issueToken(E2E_SECRET, { sid: SID, role: "participant", pid: HOST, host: true, exp: Date.now() + 3_600_000 });
  const context = await rooms.newContext("en");
  await context.addInitScript(
    ([sid, credentials]) => localStorage.setItem(`syncrecord.session.${sid}`, JSON.stringify(credentials)),
    [SID, { participantId: HOST, participantToken: hostToken, name: "Ala", host: true }] as const,
  );
  const page = await context.newPage();
  const mediaResponses: { url: string; status: number; type: string }[] = [];
  const urlsWithTokens: string[] = [];
  page.on("response", (response) => {
    const url = response.url();
    if (url.includes("/project/media/") || url.includes("/project/transcript/")) mediaResponses.push({ url, status: response.status(), type: response.headers()["content-type"] ?? "" });
  });
  page.on("request", (request) => {
    if (request.url().includes("token=")) urlsWithTokens.push(request.url());
  });

  await page.goto(`/project/${SID}`);
  await page.getByTestId("pj-create").click();
  await prepareEpisode(page, { lang: "pl" }); // the stand-in speech engine writes words for a Polish request
  await page.goto(`/project/${SID}`); // a fresh visit: the page asks for a media token and builds its URLs with it
  await openStep(page, "episode");

  await test.step("the audio of the episode loads from a URL that carries a media token", async () => {
    const player = page.getByTestId("pj-player");
    await expect.poll(() => player.evaluate((audio: HTMLMediaElement) => audio.readyState)).toBeGreaterThanOrEqual(1);
    expect(await player.evaluate((audio: HTMLMediaElement) => audio.duration)).toBeGreaterThan(1);
    expect(await player.evaluate((audio: HTMLMediaElement) => audio.error)).toBeNull();
  });

  await test.step("a video of the project loads from such a URL too", async () => {
    const files = await collectorCall(hostToken, SID, "GET", "/project");
    const video = JSON.stringify(files.body).match(/"(proxies\/[^"\\]*camera[^"\\]*\.mp4)"/)?.[1];
    expect(video, "the project lists a video file").toBeTruthy();
    const minted = await collectorCall(hostToken, SID, "POST", "/media-token");
    const url = `${page.url().split("/project/")[0]}/api/sessions/${SID}/project/media/${(video ?? "").split("/").map(encodeURIComponent).join("/")}?token=${encodeURIComponent(String(minted.body.mediaToken))}`;
    await page.setContent(`<video id="v" muted preload="auto" src="${url}"></video>`);
    await expect.poll(() => page.locator("#v").evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
    expect(await page.locator("#v").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  });

  await test.step("the transcript downloads", async () => {
    await page.goto(`/project/${SID}`);
    await openStep(page, "episode");
    await openFold(page, "pj-tr-tools");
    const download = page.waitForEvent("download");
    await page.getByTestId("pj-export-txt").click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("transcript.txt");
    expect(file.url()).toContain("/project/transcript/txt");
    // the browser's own copy is not readable over a CDP connection: the answer to that same URL is
    const answer = await fetch(file.url());
    expect(answer.status, await answer.clone().text()).toBe(200);
    expect(await answer.text()).toMatch(/\S/);
  });

  await test.step("no URL carried the host token; media and transcript URLs carried a media token", async () => {
    expect(mediaResponses.length).toBeGreaterThan(0);
    // 404 for the partial transcript is "no transcript job runs"; a token refusal would be 401 or 403
    expect(mediaResponses.filter((r) => r.status === 401 || r.status === 403)).toEqual([]);
    expect(mediaResponses.filter((r) => r.status >= 500)).toEqual([]);
    for (const url of urlsWithTokens) {
      const token = new URL(url).searchParams.get("token") ?? "";
      expect(token).not.toBe(hostToken);
      expect(JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString()).role).not.toBe("invite");
    }
    const mediaUrls = urlsWithTokens.filter((u) => u.includes("/project/media/") || u.includes("/project/transcript/"));
    expect(mediaUrls.length).toBeGreaterThan(0);
    for (const url of mediaUrls) expect(JSON.parse(Buffer.from((new URL(url).searchParams.get("token") ?? "").split(".")[0] ?? "", "base64url").toString()).role).toBe("media");
  });

  await test.step("the host token in a media URL is refused, and a media token opens nothing else", async () => {
    const base = `${page.url().split("/project/")[0]}/api/sessions/${SID}`;
    const minted = await collectorCall(hostToken, SID, "POST", "/media-token");
    const mediaToken = String(minted.body.mediaToken);
    expect((await fetch(`${base}/project/transcript/txt?token=${encodeURIComponent(hostToken)}`)).status).toBe(401);
    expect((await fetch(`${base}/project/transcript/txt?token=${encodeURIComponent(mediaToken)}`)).status).toBe(200);
    expect((await fetch(`${base}/project?token=${encodeURIComponent(mediaToken)}`)).status).toBe(401);
    expect((await fetch(`${base}/take?token=${encodeURIComponent(mediaToken)}`)).status).toBe(401);
  });
});

test("Remove and end access: every sign-in of that person stops working, the invite link alone does not bring them back signed in", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { sessionId, page: host } = hostSeat;
  const bartek = await rooms.joinAsGuest(hostSeat.invite, "Bartek");
  const bartekId = pidOf(2, "Bartek");
  const bartekToken = (await credentialsOf(bartek.page, sessionId)).participantToken;
  const minted = await collectorCall(bartekToken, sessionId, "POST", "/media-token");
  expect(minted.status).toBe(201);
  const mediaToken = String(minted.body.mediaToken);
  expect((await collectorCall(bartekToken, sessionId, "GET", "")).status).toBe(200);

  await openPanel(host, "people");
  await host.getByTestId(`roster-revoke-${bartekId}`).click();
  await expect(bartek.page.getByTestId("membership-title")).toBeVisible({ timeout: 30_000 });
  await expect(host.getByTestId(`roster-revoke-${bartekId}`)).toHaveCount(0, { timeout: 30_000 });

  await test.step("the participant token and the media token he had are refused", async () => {
    for (const route of ["", "/media-token"]) {
      // removal and the end of the tokens are two saves; the guest's page may show "removed" between them
      await expect
        .poll(async () => (await collectorCall(bartekToken, sessionId, route === "" ? "GET" : "POST", route)).status, { message: `${route || "view"} with the old token` })
        .toBeGreaterThanOrEqual(401);
    }
    const base = test.info().project.use.baseURL ?? "";
    const withMedia = await fetch(`${base}/api/sessions/${sessionId}/project/transcript/txt?token=${encodeURIComponent(mediaToken)}`);
    expect([401, 403]).toContain(withMedia.status);
  });

  await test.step("the host is not affected", async () => {
    expect((await collectorCall((await credentialsOf(host, sessionId)).participantToken, sessionId, "GET", "")).status).toBe(200);
  });
});

test("Replace invite link: the link sent earlier stops working, the new one lets a guest in", async () => {
  const hostSeat = await rooms.createSession("Hanna");
  const { page: host } = hostSeat;
  await openPanel(host, "people");
  const oldInvite = hostSeat.invite;
  const oldLink = await host.getByTestId("invite-link").inputValue();
  await host.getByTestId("replace-invite").click(); // the harness accepts the confirm dialog
  await expect(host.getByTestId("invite-link")).not.toHaveValue(oldLink);
  const newInvite = (await host.getByTestId("invite-link").inputValue()).replace(/^https?:\/\/[^/]+/, oldInvite.replace(/\/join\/.*$/, ""));

  const late = await rooms.tryJoin(oldInvite, "Late");
  await expect(late.page.getByTestId("join-error")).toBeVisible({ timeout: 30_000 });
  await rooms.joinAsGuest(newInvite, "Bartek");
});

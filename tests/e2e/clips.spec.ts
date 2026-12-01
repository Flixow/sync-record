import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, test, type Browser } from "@playwright/test";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import { captionStyleById, layoutCaptions } from "../../src/shared/captions.js";
import { wordsOnSegments } from "../../src/shared/segments.js";
import type { TranscriptFile } from "../../src/shared/transcript.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openFold, openStep } from "../support/project-page.js";
import { script } from "../support/talk.js";

// Shorts and publishing on a prepared one-camera session: clip suggestions with their reasons, in and out points that move by
// words, saving a clip and rendering it on its own (vertical, with captions), the captions and audio cleanup choices of the
// export reaching the render job, chapters, a title and description draft, and a thumbnail with a picture to download.
const SID = "clips-fixture-0001";
const PID = "p1-ala";
const DURATION_SEC = 40;

const STATEMENTS = [
  "The new model reads the whole file before it answers anything.",
  "Most of the time the slow part is the disk and not the network.",
  "We moved the cache next to the database and the latency dropped.",
  "Nobody on the team expected the migration to finish in one night.",
  "The report shows that three of the five regions are growing fast.",
  "She keeps every old version in a folder named after the release.",
  "Our biggest customer asked for a way to export everything at once.",
  "Reading the logs carefully usually shows the real cause of a crash.",
];

const SCRIPT_WORDS = script(STATEMENTS.map((text) => ({ pid: PID, text }))).words;
/** Start and end (seconds) of every statement: the recording is silent between them, as the speech detector expects. */
const SPOKEN_SEC: [number, number][] = [];
let sentenceStart = 0;
SCRIPT_WORDS.forEach((word, index) => {
  if (!word.t.endsWith(".")) return;
  SPOKEN_SEC.push([(SCRIPT_WORDS[sentenceStart]?.s ?? 0) / 1000, word.e / 1000]);
  sentenceStart = index + 1;
});

let browser: Browser;
let scratch = "";

const projectDir = path.join(E2E_DATA_DIR, "post", SID);

/** What the server stores when a priced run ends (the unit tests run it for real against a counting stand-in): the model's list, next to the rules' list the server made. */
async function storeModelList(proposals: unknown[]): Promise<void> {
  const transcript = await readFile(path.join(projectDir, "transcript.json"));
  const edl = await readFile(path.join(projectDir, "edl.json"), "utf8").then((text) => JSON.parse(text) as { rev: number }, () => ({ rev: 0 }));
  const file = JSON.parse(await readFile(path.join(projectDir, "shorts-proposals.json"), "utf8")) as Record<string, unknown>;
  const key = { transcript: createHash("sha1").update(transcript).digest("hex").slice(0, 16), edlRev: edl.rev };
  await writeFile(path.join(projectDir, "shorts-proposals.json"), JSON.stringify({ ...file, model: { key, createdAtMs: Date.now(), runId: "recorded-run", proposals, discarded: [] } }));
}
const dropFixtures = async (): Promise<void> => {
  await rm(path.join(E2E_DATA_DIR, "session", SID), { recursive: true, force: true });
  await rm(projectDir, { recursive: true, force: true });
};

test.beforeAll(async () => {
  browser = process.env.E2E_CDP_URL ? await chromium.connectOverCDP(process.env.E2E_CDP_URL) : await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined });
  await dropFixtures();
  scratch = await mkdtemp(path.join(tmpdir(), "syncrecord-clips-"));
  const speech = path.join(scratch, "speech.wav");
  const windows = SPOKEN_SEC.map(([from, to]) => `between(t,${from},${to})`).join("+");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000:duration=${DURATION_SEC}`, "-af", `volume=0:enable='1-(${windows})'`, speech]);
  await makeSyntheticSession({
    sessionId: SID,
    storageDir: E2E_DATA_DIR,
    durationSec: DURATION_SEC,
    participants: [{ name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioFile: speech }],
    eventsMs: [4000, 15_000, 28_000],
    cameraSize: "640x360",
  });
});

test.afterAll(async () => {
  await browser?.close();
  await dropFixtures();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

const probe = (file: string, entries: string, stream = "v:0"): string => execFileSync("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", entries, "-of", "csv=p=0", file]).toString().trim();

test("suggest, adjust, save and render a clip; captions and cleanup reach the render; chapters, a draft and a thumbnail", async () => {
  test.setTimeout(480_000);
  const baseURL = test.info().project.use.baseURL ?? "";
  const context = await browser.newContext({ baseURL });
  context.setDefaultTimeout(30_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL });
  const token = issueToken(E2E_SECRET, { sid: SID, role: "participant", pid: PID, host: true, exp: Date.now() + 3_600_000 });
  await context.addInitScript(
    ([sid, credentials]) => {
      try {
        localStorage.setItem(`syncrecord.session.${sid}`, JSON.stringify(credentials));
        localStorage.setItem("syncrecord.lang", localStorage.getItem("syncrecord.shotlang") ?? "en");
      } catch {
        // an opaque origin (about:blank) has no storage
      }
    },
    [SID, { participantId: PID, participantToken: token, name: "Ala", host: true }] as const,
  );
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.accept());
  const jobRequest = () => page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/project/jobs"));
  const card = page.getByTestId("pj-cl-card").first();
  // E2E_SHOTS_DIR, when set, receives screenshots of the Shorts step: the automatic cards, the priced model control, the preview with captions
  const shoot = async (name: string): Promise<void> => {
    const dir = process.env.E2E_SHOTS_DIR;
    if (!dir) return;
    await mkdir(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `shorts-${name}.png`) });
  };

  // E2E_SHOTS_PL=1 (with E2E_SHOTS_DIR) also takes the three screenshots of the follow-ups in Polish: the page is reloaded in Polish, `act` puts the
  // step in the state to be shot, and the page goes back to English; the state itself is on the server, so nothing else changes
  const shootPl = async (name: string, act?: () => Promise<void>): Promise<boolean> => {
    const dir = process.env.E2E_SHOTS_DIR;
    if (!dir || process.env.E2E_SHOTS_PL !== "1") return false;
    await mkdir(dir, { recursive: true });
    const size = page.viewportSize();
    for (const lang of ["pl", "en"]) {
      await page.evaluate((value) => localStorage.setItem("syncrecord.shotlang", value), lang);
      await page.reload();
      await openStep(page, "shorts");
      if (lang === "pl") {
        await page.setViewportSize({ width: 1440, height: 1100 });
        await act?.();
        await page.screenshot({ path: path.join(dir, `shorts-pl-${name}.png`) });
        if (size) await page.setViewportSize(size);
      }
    }
    return true;
  };

  await test.step("prepare and transcribe, then give the project a transcript long enough for clips", async () => {
    await page.goto(`/project/${SID}`);
    await page.getByTestId("pj-create").click();
    // the first step runs the whole chain; here the recordings come alone, so the clips step can be seen before a transcript exists
    await openStep(page, "details");
    await page.getByTestId("pj-prepare-again").click();
    await expect(page.getByTestId("pj-conform-status")).toHaveAttribute("data-status", "done", { timeout: 120_000 });
    await expect(page.getByTestId("pj-player")).toHaveAttribute("src", /proxies\/mix/);
    // the stand-in speech engine answers two words; the real transcript of this recording is written over its file
    await openStep(page, "shorts");
    await expect(page.getByTestId("pj-cl-suggest")).toBeDisabled();
    await expect(page.getByTestId("pj-cl-need-transcript")).toBeVisible();
    // no transcript: the step offers to write it from there, and the proposals unlock when it is done
    await expect(page.getByTestId("pj-cl-transcribe")).toBeEnabled();
    await page.getByTestId("pj-cl-tr-lang").selectOption("en");
    await page.getByTestId("pj-cl-transcribe").click();
    await expect(page.getByTestId("pj-cl-need-transcript")).toBeHidden({ timeout: 120_000 });
    const file = path.join(projectDir, "transcript.json");
    const stub: TranscriptFile = JSON.parse(await readFile(file, "utf8"));
    const first = stub.words[0];
    if (!first) throw new Error("the stand-in transcript has no words");
    await writeFile(file, JSON.stringify({ ...stub, words: SCRIPT_WORDS.map((word) => ({ ...word, src: first.src, pid: first.pid })) }));
    await page.reload();
    await openStep(page, "shorts");
    await expect(page.getByTestId("pj-cl-suggest")).toBeEnabled();
  });

  await test.step("export defaults: captions and every cleanup option are off", async () => {
    await openStep(page, "episode");
    await openFold(page, "pj-ex-section");
    await expect(page.getByTestId("pj-ex-captions-block")).toBeVisible();
    await expect(page.getByTestId("pj-ex-captions")).not.toBeChecked();
    await expect(page.getByTestId("pj-ex-captions-style")).toBeDisabled();
    for (const id of ["pj-ex-clean-level", "pj-ex-clean-gate", "pj-ex-clean-denoise"]) await expect(page.getByTestId(id)).not.toBeChecked();
    await expect(page.getByTestId("pj-ex-clean-gate-db")).toHaveValue("-30");
    await expect(page.getByTestId("pj-ex-clean-gate-db")).toBeDisabled();
    await expect(page.getByTestId("pj-ex-clean-note")).toContainText("off by default");
    await page.getByTestId("pj-ex-captions").check();
    await expect(page.getByTestId("pj-ex-captions-style").locator("option")).toHaveText(["Clean", "Bold box", "Karaoke pop", "Pop", "Minimal"]);
    await page.getByTestId("pj-ex-captions").uncheck();
  });

  await test.step("proposals are there without a click, with reasons, an excerpt and a range; the model is off and says why", async () => {
    await openStep(page, "shorts");
    // the transcript was rewritten after the job made its proposals: the server noticed and the page is shown the new ones
    await expect(card).toBeVisible();
    await expect(page.getByTestId("pj-cl-suggest")).toHaveText("Propose again");
    await expect(page.getByTestId("pj-cl-llm-note")).toHaveCount(0);
    await expect(card.locator("li[data-reason]").first()).toBeVisible();
    await expect(card.getByTestId("pj-cl-text")).toContainText("The new model reads the whole file");
    await expect(card.getByTestId("pj-cl-range")).toContainText("Ala");
    await shoot("auto-cards");
    // a server without a model says so before anyone clicks: the priced control is off, with the reason, and the rules' list stays
    await expect(page.getByTestId("pj-cl-model-none")).toBeVisible();
    await expect(page.getByTestId("pj-cl-model-ask")).toBeDisabled();
    await expect(page.getByTestId("pj-cl-group-rule")).toBeVisible();
    await expect(page.getByTestId("pj-cl-group-model")).toHaveCount(0);
    const count = await page.getByTestId("pj-cl-card").count();
    expect(count).toBeGreaterThanOrEqual(1);
    expect(count).toBeLessThanOrEqual(3);
    // a discard persists across a reload
    const gone = await card.getAttribute("data-id");
    await card.getByTestId("pj-cl-discard").click();
    await expect(page.getByTestId("pj-cl-card")).toHaveCount(count - 1);
    await page.reload();
    await openStep(page, "shorts");
    await expect(page.getByTestId("pj-cl-group-rule")).toBeVisible();
    await expect(page.locator(`[data-testid="pj-cl-card"][data-id="${gone}"]`)).toHaveCount(0);
    // propose again brings the best of the rest (never the discarded one)
    await page.getByTestId("pj-cl-suggest").click();
    await expect(page.getByTestId("pj-cl-searching")).toBeHidden({ timeout: 30_000 });
    await expect(page.locator(`[data-testid="pj-cl-card"][data-id="${gone}"]`)).toHaveCount(0);
    // the fixture has one proposal and the next steps need it: dropping the stored file makes the server compute the list again
    await rm(path.join(projectDir, "shorts-proposals.json"));
    await page.reload();
    await openStep(page, "shorts");
    await expect(card).toBeVisible();
    await expect(page.locator(`[data-testid="pj-cl-card"][data-id="${gone}"]`)).toHaveCount(1);
  });

  await test.step("the in and out points move one word at a time", async () => {
    const start = Number(await card.getAttribute("data-start"));
    const end = Number(await card.getAttribute("data-end"));
    await card.getByTestId("pj-cl-in-later").click();
    const later = Number(await card.getAttribute("data-start"));
    expect(later).toBeGreaterThan(start);
    expect(later - start).toBeLessThan(1000);
    await expect(card.getByTestId("pj-cl-in-later")).toBeFocused();
    await card.getByTestId("pj-cl-in-earlier").click();
    expect(Number(await card.getAttribute("data-start"))).toBe(start);
    await card.getByTestId("pj-cl-out-earlier").click();
    const shorter = Number(await card.getAttribute("data-end"));
    expect(shorter).toBeLessThan(end);
    await card.getByTestId("pj-cl-out-later").click();
    expect(Number(await card.getAttribute("data-end"))).toBe(end);
  });

  await test.step("play range: the player goes to the start and stops at the end", async () => {
    const start = Number(await card.getAttribute("data-start"));
    const end = Number(await card.getAttribute("data-end"));
    const audio = (): Promise<{ at: number; paused: boolean }> => page.evaluate(() => {
      const element = document.querySelector<HTMLAudioElement>('[data-testid="pj-player"]');
      return { at: element?.currentTime ?? -1, paused: element?.paused ?? true };
    });
    await card.getByTestId("pj-cl-play").click();
    await expect.poll(async () => (await audio()).at).toBeGreaterThanOrEqual(start / 1000 - 0.2);
    await expect.poll(async () => (await audio()).paused).toBe(false);
    await page.evaluate((target) => {
      const element = document.querySelector<HTMLAudioElement>('[data-testid="pj-player"]');
      if (element) element.currentTime = target;
    }, end / 1000 - 0.4);
    await expect.poll(async () => (await audio()).paused, { timeout: 10_000 }).toBe(true);
    expect((await audio()).at).toBeGreaterThanOrEqual(end / 1000 - 0.5);
  });

  await test.step("a rough cut of the proposal is made by ffmpeg and can be watched before approving", async () => {
    await card.getByTestId("pj-cl-cut").click();
    await expect(card.getByTestId("pj-cl-cut-media")).toBeVisible({ timeout: 120_000 });
    expect(await card.getByTestId("pj-cl-cut-media").getAttribute("src")).toMatch(/previews\/clip-\d+-\d+\.mp4/);
    await expect(card.getByTestId("pj-cl-cut")).toHaveText("Make it again");
  });

  await test.step("a compilation in the model's order: excerpts, hook, rough cut, approve with the excerpts in order, hand-off to the render", async () => {
    // the stand-in server has no model, so the answer of the shorts agent is recorded: two excerpts, the later one first
    const ms = (index: number): { s: number; e: number } => ({ s: Math.round((SPOKEN_SEC[index]?.[0] ?? 0) * 1000), e: Math.round((SPOKEN_SEC[index]?.[1] ?? 0) * 1000) });
    const parts = [ms(6), ms(1)];
    const recorded = {
      source: "agent",
      llmUsed: true,
      llmAvailable: true,
      llmFailure: null,
      suggestions: [{ id: "clip-c2-recorded", s: Math.min(parts[0]?.s ?? 0, parts[1]?.s ?? 0), e: Math.max(parts[0]?.e ?? 0, parts[1]?.e ?? 0), score: 9, reasons: ["agent", "compilation"], title: "The cache story, backwards", hook: "Nobody expected it.", why: "Opens on the payoff.", speakers: [PID], source: "agent", segments: parts }],
    };
    // the page follows a server-side run: both the click (POST) and the look (GET) get the finished recorded run
    const recordedRun = { run: { id: "recorded-run", status: "done", stage: null, params: { llm: true, count: 4 }, startedAtMs: 1, endedAtMs: 2, error: null, detail: null, result: { ...recorded, llmAsked: true } } };
    const offer = { available: true, local: false, model: "claude-opus-5-5", estimate: { inputTokens: 21_000, typicalOutputTokens: 2500, maxOutputTokens: 16_096, usdTypical: 0.1675, usdMax: 0.5072 } };
    let modelRequests = 0;
    // only the priced click is answered by the recording; "Propose again" (llm: false) is a real run of the rules on the server
    let recordedLatest = false;
    await page.route("**/project/clips/suggest", async (route) => {
      const post = route.request().method() === "POST";
      if (post && (route.request().postDataJSON() as { llm?: boolean }).llm !== true) {
        recordedLatest = false;
        return route.continue();
      }
      if (post) {
        modelRequests += 1;
        recordedLatest = true;
        // what the server stores when a priced run ends (unit-tested there): the model's list, beside the rules' own
        await storeModelList(recorded.suggestions);
      }
      if (!recordedLatest) return route.continue();
      return route.fulfill({ status: post ? 202 : 200, json: recordedRun });
    });
    // the proposals are the server's own (the rules' list and, after the click, the stored model list); only the price of the model is made up, as the stand-in server has no model
    await page.route("**/project/clips/proposals", async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as { modelList: { createdAtMs: number; proposals: unknown[] } | null; model: object };
      return route.fulfill({ json: { ...body, model: { ...offer, replaces: body.modelList ? { createdAtMs: body.modelList.createdAtMs, count: body.modelList.proposals.length } : null } } });
    });
    await page.reload();
    await openStep(page, "shorts");
    // the priced control shows what the request would cost before anyone clicks, and nothing was asked yet
    await expect(page.getByTestId("pj-cl-model-cost")).toContainText("about 0.17 USD");
    await expect(page.getByTestId("pj-cl-model-cost")).toContainText("at most 0.51 USD");
    await expect(page.getByTestId("pj-cl-model-cost")).toContainText("estimate");
    await expect(page.getByTestId("pj-cl-model-remote")).toBeVisible();
    await expect(page.getByTestId("pj-cl-model-replaces")).toHaveCount(0);
    await page.getByTestId("pj-cl-model").scrollIntoViewIfNeeded();
    await shoot("priced-model-control");
    expect(modelRequests).toBe(0);
    await page.getByTestId("pj-cl-model-ask").click();
    await expect(page.getByTestId("pj-cl-llm-note")).toHaveAttribute("data-state", "used");
    expect(modelRequests).toBe(1);
    // the model's list comes beside the rules' proposals, not instead of them; the next click would replace it, and the page says so
    await expect(page.getByTestId("pj-cl-group-rule")).toBeVisible();
    await expect(page.getByTestId("pj-cl-group-model")).toBeVisible();
    await expect(page.getByTestId("pj-cl-model-replaces")).toContainText("replaces the model's list");
    await expect(page.getByTestId("pj-cl-model-stale")).toHaveCount(0);
    const compilation = page.locator('[data-testid="pj-cl-card"][data-list="model"]');
    await expect(compilation).toHaveAttribute("data-segments", "2");
    await expect(compilation.getByTestId("pj-cl-hook")).toContainText("Nobody expected it.");
    await expect(compilation.getByTestId("pj-cl-range")).toContainText("2 excerpts");
    await expect(compilation.getByTestId("pj-cl-seg")).toHaveCount(2);
    await expect(compilation.getByTestId("pj-cl-seg").first()).toContainText("Our biggest customer");
    await expect(compilation.getByTestId("pj-cl-seg").nth(1)).toContainText("Most of the time the slow part");
    // the in-browser preview plays the excerpts in the short's order: the later one in the recording comes first, then the earlier one
    const at = (): Promise<number> => page.evaluate(() => document.querySelector<HTMLAudioElement>('[data-testid="pj-player"]')?.currentTime ?? -1);
    const first = parts[0] as { s: number; e: number };
    const second = parts[1] as { s: number; e: number };
    await compilation.getByTestId("pj-cl-play").click();
    await expect(page.getByTestId("pj-clip-overlay")).toBeVisible();
    await expect(page.getByTestId("pj-lay-canvas")).toHaveAttribute("data-aspect", "9:16");
    await expect.poll(at).toBeGreaterThanOrEqual(first.s / 1000 - 0.2);
    await expect(page.getByTestId("pj-clip-caption")).toBeVisible();
    await shoot("preview-captions");
    // sample what the overlay says while the preview plays, together with the player's position
    const samples = await page.evaluate(async () => {
      const audio = document.querySelector<HTMLAudioElement>('[data-testid="pj-player"]');
      const found: { at: number; text: string; hook: boolean }[] = [];
      const started = performance.now();
      while (audio && !audio.paused && performance.now() - started < 20_000) {
        const caption = document.querySelector<HTMLElement>('[data-testid="pj-clip-caption"]');
        const hook = document.querySelector<HTMLElement>('[data-testid="pj-clip-hookcard"]');
        found.push({ at: audio.currentTime * 1000, text: caption && !caption.hidden ? (caption.dataset.text ?? "") : "", hook: hook !== null && !hook.hidden });
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return found;
    });
    // segment 2 played after segment 1, and the preview stopped at its end
    const inFirst = samples.filter((sample) => sample.at >= first.s && sample.at < first.e);
    const inSecond = samples.filter((sample) => sample.at >= second.s && sample.at < second.e);
    expect(inFirst.length).toBeGreaterThan(5);
    expect(inSecond.length).toBeGreaterThan(5);
    expect(samples.findIndex((sample) => sample.at >= second.s && sample.at < second.e)).toBeGreaterThan(samples.findLastIndex((sample) => sample.at >= first.s && sample.at < first.e) - 1);
    expect(await page.evaluate(() => document.querySelector<HTMLAudioElement>('[data-testid="pj-player"]')?.paused)).toBe(true);
    await expect(page.getByTestId("pj-clip-overlay")).toBeHidden();
    // the overlay text at time t is the caption event at t of the layout the render burns in
    const style = captionStyleById("clean");
    expect(style).not.toBeNull();
    const events = layoutCaptions(wordsOnSegments(SCRIPT_WORDS, parts), { width: 1080, height: 1920 }, style as NonNullable<typeof style>);
    const shortAt = (ms: number): number => (ms >= first.s && ms < first.e ? ms - first.s : first.e - first.s + (ms - second.s));
    let compared = 0;
    for (const sample of [...inFirst, ...inSecond]) {
      const t = shortAt(sample.at);
      if (events.some((event) => Math.abs(event.s - t) < 90 || Math.abs(event.e - t) < 90)) continue;
      const event = events.find((item) => t >= item.s && t < item.e);
      expect(sample.text, `overlay at ${Math.round(t)} ms of the short`).toBe(event ? event.lines.join(" ") : "");
      compared += 1;
    }
    expect(compared).toBeGreaterThan(20);
    expect(samples.some((sample) => sample.text !== "")).toBe(true);
    // the hook card shows over the first two seconds only
    const inside = [...inFirst, ...inSecond];
    expect(inside.filter((sample) => shortAt(sample.at) < 1900).every((sample) => sample.hook)).toBe(true);
    expect(inside.filter((sample) => shortAt(sample.at) > 2100).some((sample) => sample.hook)).toBe(false);
    // each excerpt has its own in and out points
    await expect(compilation.getByTestId("pj-cl-in-later")).toHaveCount(2);
    const before = await compilation.getByTestId("pj-cl-seg").nth(1).getAttribute("data-start");
    await compilation.locator('[data-testid="pj-cl-in-later"][data-seg="1"]').click();
    expect(Number(await compilation.getByTestId("pj-cl-seg").nth(1).getAttribute("data-start"))).toBeGreaterThan(Number(before));
    expect(await compilation.getByTestId("pj-cl-seg").first().getAttribute("data-start")).toBe(String(parts[0]?.s));
    // the rough cut: ffmpeg joins the excerpts in the order of the short
    const cutRequest = jobRequest();
    await compilation.getByTestId("pj-cl-cut").click();
    const cutBody: { kind: string; params: { segments: { s: number; e: number }[]; clip: string } } = (await cutRequest).postDataJSON();
    expect(cutBody.kind).toBe("short-preview");
    expect(cutBody.params.segments).toHaveLength(2);
    expect(cutBody.params.segments[0]?.s).toBe(parts[0]?.s);
    await expect(compilation.getByTestId("pj-cl-cut-media")).toBeVisible({ timeout: 120_000 });
    // approve: the saved short keeps the excerpts in order and the hook
    await compilation.getByTestId("pj-cl-save").click();
    const saved = page.locator('[data-testid="pj-cl-row"]').filter({ hasText: "The cache story, backwards" });
    await expect(saved).toHaveCount(1);
    await expect(saved).toContainText("2 excerpts");
    await expect(saved.getByTestId("pj-cl-hook-text")).toHaveValue("Nobody expected it.");
    await expect(saved.getByTestId("pj-cl-row-play")).toBeEnabled();
    // the approved row shows the same rough cut, and changing the row (here its format) does not replace the video: a cut that plays goes on playing
    await expect(saved.getByTestId("pj-cl-cut-media")).toBeVisible();
    await saved.getByTestId("pj-cl-cut-media").evaluate((element) => element.setAttribute("data-mark", "kept"));
    await saved.getByTestId("pj-cl-preset").selectOption("youtube-1080p30");
    await expect(saved.getByTestId("pj-cl-preset")).toHaveValue("youtube-1080p30");
    await expect(saved.getByTestId("pj-cl-cut-media")).toHaveAttribute("data-mark", "kept");
    await saved.getByTestId("pj-cl-preset").selectOption("vertical-1080p30");
    await expect(saved.getByTestId("pj-cl-preset")).toHaveValue("vertical-1080p30");
    const stored: { clips: { id: string; segments?: { s: number; e: number }[]; hook?: string }[] } = JSON.parse(await readFile(path.join(projectDir, "clips.json"), "utf8"));
    const kept = stored.clips.find((clip) => clip.id === (cutBody.params.clip));
    expect(kept?.hook).toBe("Nobody expected it.");
    expect(kept?.segments?.[0]?.s).toBe(parts[0]?.s);
    // the episode is edited after the list was made: a cut inside the model's first excerpt. The list stays, beside the rules' own, says so in
    // words, and marks the proposal that now crosses the cut; reload and "Propose again" neither remove it nor ask the model again
    const edlNow = (await (await page.request.get(`/api/sessions/${SID}/project/edl`, { headers: { authorization: `Bearer ${token}` } })).json()) as { rev: number };
    const cutAt = { s: first.s + 1500, e: first.s + 2500 };
    const cutSaved = await page.request.put(`/api/sessions/${SID}/project/edl`, { headers: { authorization: `Bearer ${token}` }, data: { baseRev: edlNow.rev, removed: [cutAt] } });
    expect(cutSaved.ok()).toBe(true);
    await page.reload();
    await openStep(page, "shorts");
    await expect(page.getByTestId("pj-cl-group-rule")).toBeVisible();
    await expect(page.getByTestId("pj-cl-model-stale")).toContainText("edited after this list was made");
    await expect(page.getByTestId("pj-cl-model-stale")).toHaveAttribute("data-outdated", "1");
    await expect(page.getByTestId("pj-cl-model-stale")).toContainText("The model was not asked again");
    await expect(compilation.getByTestId("pj-cl-outdated")).toContainText("cuts into this proposal");
    await shoot("model-list-after-edit");
    await shootPl("model-list-after-edit", async () => {
      await expect(page.getByTestId("pj-cl-model-stale")).toBeVisible();
      await page.setViewportSize({ width: 1440, height: 2300 });
      await page.getByTestId("pj-cl-group-rule").scrollIntoViewIfNeeded();
    });
    await page.getByTestId("pj-cl-suggest").click();
    await expect(page.getByTestId("pj-cl-searching")).toBeHidden({ timeout: 30_000 });
    await expect(compilation).toHaveCount(1);
    await expect(compilation.getByTestId("pj-cl-outdated")).toBeVisible();
    expect(modelRequests).toBe(1);
    // a discard of a model proposal persists like a rules one, across a reload
    await compilation.getByTestId("pj-cl-discard").click();
    await expect(compilation).toHaveCount(0);
    await page.reload();
    await openStep(page, "shorts");
    await expect(page.getByTestId("pj-cl-group-model")).toBeVisible();
    await expect(page.getByTestId("pj-cl-model-empty")).toBeVisible();
    await expect(compilation).toHaveCount(0);
    // the next priced click replaces the list: a new, current one
    await page.getByTestId("pj-cl-model-ask").click();
    await expect(compilation).toHaveCount(1);
    await expect(page.getByTestId("pj-cl-model-stale")).toHaveCount(0);
    expect(modelRequests).toBe(2);
    const undone = await page.request.put(`/api/sessions/${SID}/project/edl`, { headers: { authorization: `Bearer ${token}` }, data: { baseRev: edlNow.rev + 1, removed: [] } });
    expect(undone.ok()).toBe(true);
    // the hand-off: rendering it sends the excerpts in order (the request is stopped here; the render itself is tested on the server)
    await page.route("**/project/jobs", (route) => route.abort());
    // the effects controls have their defaults (only the hook card is on); a compilation can pick its joins, the others do not
    await saved.getByTestId("pj-cl-fx").locator("> summary").click();
    await expect(saved.getByTestId("pj-cl-fx-hook")).toBeChecked();
    await expect(saved.getByTestId("pj-cl-fx-pushin")).not.toBeChecked();
    await expect(saved.getByTestId("pj-cl-fx-transitions")).toHaveValue("cut");
    await saved.getByTestId("pj-cl-fx-transitions").selectOption("crossfade");
    await saved.getByTestId("pj-cl-fx-pushin").check();
    await saved.getByTestId("pj-cl-fx-endcard").check();
    const renderRequest = jobRequest();
    await saved.getByTestId("pj-cl-render").click();
    const renderBody: { kind: string; params: { effects: unknown; segments: { s: number; e: number }[]; range?: unknown; clip: string; preset: string } } = (await renderRequest).postDataJSON();
    expect(renderBody.kind).toBe("render");
    expect(renderBody.params).toMatchObject({ preset: "vertical-1080p30", clip: cutBody.params.clip });
    expect(renderBody.params.segments[0]?.s).toBe(parts[0]?.s);
    expect(renderBody.params.range).toBeUndefined();
    expect(renderBody.params.effects).toEqual({ hook: "Nobody expected it.", transitions: "crossfade", pushIn: true, progressBar: false, endCard: { title: "The cache story, backwards", line: "Full episode in the description" } });
    // the choices were saved with the short: after a reload, and in the stored file the render and other server code read
    await page.reload();
    await openStep(page, "shorts");
    const again = page.locator('[data-testid="pj-cl-row"]').filter({ hasText: "The cache story, backwards" });
    await again.getByTestId("pj-cl-fx").locator("> summary").click();
    await expect(again.getByTestId("pj-cl-fx-transitions")).toHaveValue("crossfade");
    await expect(again.getByTestId("pj-cl-fx-pushin")).toBeChecked();
    await expect(again.getByTestId("pj-cl-fx-endcard")).toBeChecked();
    await expect(again.getByTestId("pj-cl-fx-progress")).not.toBeChecked();
    const afterToggles: { clips: { id: string; hook?: string; style?: Record<string, unknown> }[] } = JSON.parse(await readFile(path.join(projectDir, "clips.json"), "utf8"));
    expect(afterToggles.clips.find((clip) => clip.id === cutBody.params.clip)?.style).toEqual({ hookCard: true, captions: null, transitions: "crossfade", pushIn: true, progressBar: false, endCard: true });
    // the hook text: edit it, and it is the one the render takes; empty means no hook card
    await again.getByTestId("pj-cl-hook-text").fill("A hook I wrote myself");
    await again.getByTestId("pj-cl-hook-text").blur();
    await expect(again.getByTestId("pj-cl-hook-count")).toContainText("21 of 70");
    await expect.poll(async () => (JSON.parse(await readFile(path.join(projectDir, "clips.json"), "utf8")) as typeof afterToggles).clips.find((clip) => clip.id === cutBody.params.clip)?.hook).toBe("A hook I wrote myself");
    await expect(again.getByTestId("pj-cl-hook-text")).toHaveAttribute("maxlength", "70");
    const hookRequest = jobRequest();
    await again.getByTestId("pj-cl-render").click();
    expect(((await hookRequest).postDataJSON() as { params: { effects: { hook: unknown } } }).params.effects.hook).toBe("A hook I wrote myself");
    await again.getByTestId("pj-cl-hook-text").fill("");
    await again.getByTestId("pj-cl-hook-text").blur();
    await expect.poll(async () => (JSON.parse(await readFile(path.join(projectDir, "clips.json"), "utf8")) as typeof afterToggles).clips.find((clip) => clip.id === cutBody.params.clip)?.hook).toBe("");
    const emptyRequest = jobRequest();
    await again.getByTestId("pj-cl-render").click();
    expect(((await emptyRequest).postDataJSON() as { params: { effects: { hook: unknown } } }).params.effects.hook).toBe(false);
    await page.unroute("**/project/jobs");
    await page.unroute("**/project/clips/suggest");
    await page.unroute("**/project/clips/proposals");
    await again.getByTestId("pj-cl-delete").click();
    await expect(again).toHaveCount(0);
    await expect(page.getByTestId("pj-cl-row")).toHaveCount(0);
    // back to the rule-based list for the steps that follow: the model's list is dropped from the stored file, as this fixture has no model
    const proposalsFile = JSON.parse(await readFile(path.join(projectDir, "shorts-proposals.json"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(projectDir, "shorts-proposals.json"), JSON.stringify({ ...proposalsFile, model: null }));
    await page.reload();
    await openStep(page, "shorts");
    await page.getByTestId("pj-cl-suggest").click();
    await expect(page.getByTestId("pj-cl-card").first()).toHaveAttribute("data-segments", "1");
    await expect(page.getByTestId("pj-cl-card").first().getByTestId("pj-cl-text")).toContainText("The new model reads the whole file");
  });

  await test.step("approve the proposal; it survives a reload with the vertical preset", async () => {
    await card.getByTestId("pj-cl-save").click();
    const row = page.getByTestId("pj-cl-row");
    await expect(row).toHaveCount(1);
    await expect(card.getByTestId("pj-cl-save")).toBeDisabled();
    await expect(row.getByTestId("pj-cl-preset")).toHaveValue("vertical-1080p30");
    await expect(row.getByTestId("pj-cl-captions")).toHaveValue("clean");
    await page.reload();
    await expect(page.getByTestId("pj-cl-row")).toHaveCount(1);
    await expect(page.getByTestId("pj-cl-saved-empty")).toBeHidden();
  });

  await test.step("the preview draws the effects that are switched on and none that are off: the progress bar and the push-in", async () => {
    const row = page.getByTestId("pj-cl-row");
    const drawn = (): Promise<{ bar: boolean; width: number; zoomed: boolean }> =>
      page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="pj-clip-progress"]');
        const canvas = document.querySelector<HTMLElement>('[data-testid="pj-lay-canvas"]');
        const picture = Array.from(canvas?.children ?? []).filter((child) => child.getAttribute("data-testid") !== "pj-clip-overlay") as HTMLElement[];
        return { bar: bar !== null && !bar.hidden, width: bar ? Number.parseFloat(bar.style.width || "0") : 0, zoomed: picture.some((child) => child.style.transform.startsWith("scale(")) };
      });
    const play = row.getByTestId("pj-cl-row-play");
    // the defaults: only the hook card (the hook text came from the proposal)
    await expect(row.getByTestId("pj-cl-hook-text")).not.toHaveValue("");
    await play.click();
    await expect(page.getByTestId("pj-clip-hookcard")).toBeVisible();
    await expect.poll(async () => (await page.getByTestId("pj-clip-caption").isVisible()) || (await page.getByTestId("pj-clip-hookcard").isVisible())).toBe(true);
    expect(await drawn()).toMatchObject({ bar: false, zoomed: false });
    await play.click();
    await expect(page.getByTestId("pj-clip-overlay")).toBeHidden();
    // two switches on: the bar fills as the short plays and the picture grows from 1.00
    await row.getByTestId("pj-cl-fx").locator("> summary").click();
    await row.getByTestId("pj-cl-fx-progress").check();
    await row.getByTestId("pj-cl-fx-pushin").check();
    await play.click();
    await expect.poll(async () => (await drawn()).width, { timeout: 15_000 }).toBeGreaterThan(5);
    const on = await drawn();
    expect(on).toMatchObject({ bar: true, zoomed: true });
    await shoot("preview-progress-pushin");
    await expect.poll(async () => (await drawn()).width, { timeout: 15_000 }).toBeGreaterThan(on.width);
    await play.click();
    await expect(page.getByTestId("pj-clip-overlay")).toBeHidden();
    const taken = [
      await shootPl("effects-hook-text", async () => {
        await row.getByTestId("pj-cl-fx").locator("> summary").click();
        await row.getByTestId("pj-cl-hook-text").scrollIntoViewIfNeeded();
      }),
      await shootPl("preview-progress-pushin", async () => {
        await play.click();
        await expect.poll(async () => (await drawn()).width, { timeout: 30_000 }).toBeGreaterThan(30);
      }),
    ];
    // a reload closed the fold
    if (taken.some(Boolean)) await row.getByTestId("pj-cl-fx").locator("> summary").click();
    // and off again: nothing of them is drawn
    await row.getByTestId("pj-cl-fx-progress").uncheck();
    await row.getByTestId("pj-cl-fx-pushin").uncheck();
    await play.click();
    await expect(page.getByTestId("pj-clip-overlay")).toBeVisible();
    await expect.poll(async () => (await page.getByTestId("pj-clip-caption").isVisible()) || (await page.getByTestId("pj-clip-hookcard").isVisible()), { timeout: 15_000 }).toBe(true);
    expect(await drawn()).toMatchObject({ bar: false, zoomed: false });
    await play.click();
    await expect(page.getByTestId("pj-clip-overlay")).toBeHidden();
    // the choices are the short's own: saved on the server, so another window sees them
    await expect.poll(async () => (JSON.parse(await readFile(path.join(projectDir, "clips.json"), "utf8")) as { clips: { style?: unknown }[] }).clips[0]?.style).toBeUndefined();
  });

  await test.step("audio cleanup and captions choices reach the render job; a missing denoise model offers its download", async () => {
    await openStep(page, "episode");
    await openFold(page, "pj-ex-section");
    await page.getByTestId("pj-ex-preset").selectOption("audio-mp3");
    await expect(page.getByTestId("pj-ex-captions-block")).toBeHidden();
    await page.getByTestId("pj-ex-clean-level").check();
    await page.getByTestId("pj-ex-clean-gate").check();
    await expect(page.getByTestId("pj-ex-clean-gate-db")).toBeEnabled();
    await page.getByTestId("pj-ex-clean-gate-db").fill("0");
    await page.getByTestId("pj-ex-render").click();
    await expect(page.getByTestId("pj-ex-invalid-gate")).toBeVisible();
    await page.getByTestId("pj-ex-clean-gate-db").fill("-40");
    await page.getByTestId("pj-ex-clean-denoise").check();

    const refused = jobRequest();
    await page.getByTestId("pj-ex-render").click();
    const refusedBody: { kind: string; params: Record<string, unknown> } = (await refused).postDataJSON();
    expect(refusedBody.kind).toBe("render");
    expect(refusedBody.params).toEqual({ preset: "audio-mp3", lufs: -16, truePeakDb: -1, clean: { level: true, bleedGate: true, bleedGateDb: -40, denoise: true } });
    await expect(page.getByTestId("pj-ex-denoise-missing")).toBeVisible();
    await expect(page.getByTestId("pj-ex-row")).toHaveCount(0);
    await expect(page.getByTestId("pj-error")).toHaveCount(0);

    // the download is a network call: the test answers it and checks that the panel reacts
    await page.route("**/audio/denoise-model", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) }));
    await page.getByTestId("pj-ex-denoise-download").click();
    await expect(page.getByTestId("pj-ex-denoise-ready")).toBeVisible();
    await page.unroute("**/audio/denoise-model");

    await page.getByTestId("pj-ex-clean-denoise").uncheck();
    const accepted = jobRequest();
    await page.getByTestId("pj-ex-render").click();
    const acceptedBody: { kind: string; params: Record<string, unknown> } = (await accepted).postDataJSON();
    expect(acceptedBody.params).toEqual({ preset: "audio-mp3", lufs: -16, truePeakDb: -1, clean: { level: true, bleedGate: true, bleedGateDb: -40, denoise: false } });
    await expect(page.getByTestId("pj-ex-row")).toHaveCount(1, { timeout: 120_000 });
    await expect(page.getByTestId("pj-ex-row")).toHaveAttribute("data-preset", "audio-mp3");
  });

  await test.step("a video export sends the captions style, or false when they are off", async () => {
    await page.getByTestId("pj-ex-preset").selectOption("youtube-1080p30");
    await expect(page.getByTestId("pj-ex-captions-block")).toBeVisible();
    await page.getByTestId("pj-ex-captions").check();
    await page.getByTestId("pj-ex-captions-style").selectOption("minimal");
    // nothing is rendered: the request is held back and answered by the test
    await page.route("**/project/jobs", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_field" }) }));
    const burned = jobRequest();
    await page.getByTestId("pj-ex-render").click();
    const burnedBody: { params: Record<string, unknown> } = (await burned).postDataJSON();
    expect(burnedBody.params).toMatchObject({ preset: "youtube-1080p30", captions: { style: "minimal" } });
    expect(burnedBody.params).toHaveProperty("clean");
    await page.getByTestId("pj-ex-captions").uncheck();
    const plain = jobRequest();
    await page.getByTestId("pj-ex-render").click();
    const plainBody: { params: Record<string, unknown> } = (await plain).postDataJSON();
    expect(plainBody.params).toMatchObject({ captions: false });
    await page.unroute("**/project/jobs");
    await page.getByTestId("pj-ex-clean-level").uncheck();
    await page.getByTestId("pj-ex-clean-gate").uncheck();
  });

  await test.step("render the saved clip: vertical, captions, its own range; the file is in the exports", async () => {
    await openStep(page, "shorts");
    const row = page.getByTestId("pj-cl-row");
    const id = (await row.getAttribute("data-id")) ?? "";
    expect(id).toMatch(/^clip-\d+-\d+$/);
    // the preview copies were removed after the first export (the default retention): the clip can no longer be played
    await expect(row.getByTestId("pj-cl-row-play")).toBeDisabled();
    await expect(row.getByTestId("pj-cl-cut-nomedia")).toBeVisible();
    await row.getByTestId("pj-cl-captions").selectOption("bold-box");
    const request = jobRequest();
    await row.getByTestId("pj-cl-render").click();
    const body: { kind: string; params: { preset: string; captions: { style: string }; range: { s: number; e: number }; clip: string } } = (await request).postDataJSON();
    expect(body.kind).toBe("render");
    expect(body.params.preset).toBe("vertical-1080p30");
    expect(body.params.captions).toEqual({ style: "bold-box" });
    // one stretch has no joins: the transitions control is off, and the defaults add the hook card only
    await expect(row.getByTestId("pj-cl-fx-transitions")).toBeDisabled();
    expect((body.params as unknown as { effects: Record<string, unknown> }).effects).toMatchObject({ transitions: "cut", pushIn: false, progressBar: false, endCard: false });
    expect(body.params.clip).toBe(id);
    expect(id).toBe(`clip-${body.params.range.s}-${body.params.range.e}`);

    await expect(row.getByTestId("pj-cl-done")).toBeVisible({ timeout: 240_000 });
    const exported = page.locator('[data-testid="pj-ex-row"][data-preset="vertical-1080p30"]');
    await expect(exported).toHaveCount(1);
    const href = (await exported.getByTestId("pj-ex-download").getAttribute("href")) ?? "";
    expect(await exported.getByTestId("pj-ex-download").getAttribute("download")).toContain(id);
    const response = await context.request.get(href);
    expect(response.status()).toBe(200);
    const file = path.join(scratch, "clip.mp4");
    await writeFile(file, await response.body());
    expect(probe(file, "stream=width,height")).toBe("1080,1920");
    expect(Math.abs(Number(probe(file, "format=duration", "v:0")) - (body.params.range.e - body.params.range.s) / 1000)).toBeLessThan(0.6);
    // the subtitle files sit next to the video
    const folder = path.join(projectDir, "exports", (await exported.getAttribute("data-id")) ?? "");
    await access(path.join(folder, `export-vertical-1080p30-${id}.srt`));
    await access(path.join(folder, `export-vertical-1080p30-${id}.vtt`));
  });

  await test.step("the full edit: offered only when the server names a renderer; one click, progress, the file in the exports, a failure says why", async () => {
    await openStep(page, "shorts");
    const row = page.getByTestId("pj-cl-row");
    const id = (await row.getAttribute("data-id")) ?? "";
    // a server without STUDIO_RENDER_COMMAND says so in the project state (settings.studioRender) and the page offers nothing
    await page.route("**/api/sessions/*/project", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const state = await response.json();
      await route.fulfill({ response, json: { ...state, settings: { ...state.settings, studioRender: false } } });
    });
    await page.reload();
    await openStep(page, "shorts");
    await expect(row.getByTestId("pj-cl-render")).toBeVisible();
    await expect(page.getByTestId("pj-cl-studio")).toHaveCount(0);
    await expect(page.getByTestId("pj-cl-studio-start")).toHaveCount(0);
    // and no sentence of the page speaks of it
    await expect(page.getByTestId("pj-cl-handoff")).not.toContainText(/studio renderer|full edit|pełny montaż/i);
    await page.unroute("**/api/sessions/*/project");
    // with a renderer named (the e2e server names a stand-in worker): the offer, with its one line and the 3D card switch
    await page.reload();
    await openStep(page, "shorts");
    const offer = row.getByTestId("pj-cl-studio");
    await expect(offer).toBeVisible();
    await expect(row.getByTestId("pj-cl-studio-hint")).toContainText("minutes");
    await expect(row.getByTestId("pj-cl-studio-3d")).toBeChecked();
    await shoot("full-edit-offer");
    const request = jobRequest();
    await row.getByTestId("pj-cl-studio-start").click();
    const body: { kind: string; params: { clip: string; card3d: boolean } } = (await request).postDataJSON();
    expect(body.kind).toBe("short-studio-render");
    expect(body.params).toEqual({ clip: id, card3d: true });
    await expect(row.getByTestId("pj-cl-studio-download")).toBeVisible({ timeout: 180_000 });
    const exported = page.locator('[data-testid="pj-ex-row"][data-preset="studio-short"]');
    await expect(exported).toHaveCount(1);
    const response = await context.request.get((await exported.getByTestId("pj-ex-download").getAttribute("href")) ?? "");
    expect(response.status()).toBe(200);
    const file = path.join(scratch, "studio-short.mp4");
    await writeFile(file, await response.body());
    expect(probe(file, "stream=width,height")).toBe("1080,1920");
    await shoot("full-edit-done");
  });

  await test.step("chapters follow YouTube's rules and can be copied", async () => {
    await openStep(page, "cover");
    const text = page.getByTestId("pj-pub-chapters-text");
    await expect(text).toBeVisible();
    const lines = (await text.inputValue()).split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines[0]).toMatch(/^00:00 \S/);
    await expect(page.getByTestId("pj-pub-chapters-ok")).toBeVisible();
    await expect(page.getByTestId("pj-pub-chapters-issues")).toHaveCount(0);
    await page.getByTestId("pj-pub-chapters-copy").click();
    await expect(page.getByTestId("pj-pub-chapters-copy")).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(lines.join("\n"));
  });

  await test.step("a title and description draft, copyable; the model is only asked when ticked", async () => {
    await expect(page.getByTestId("pj-pub-llm")).not.toBeChecked();
    await page.getByTestId("pj-pub-draft").click();
    await expect(page.getByTestId("pj-pub-title")).toHaveCount(3);
    await expect(page.getByTestId("pj-pub-description")).toHaveValue(/00:00/);
    await expect(page.getByTestId("pj-pub-llm-note")).toHaveCount(0);
    const title = await page.getByTestId("pj-pub-title").first().inputValue();
    expect(title.length).toBeGreaterThan(5);
    await page.getByTestId("pj-pub-title-copy").first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(title);
    await page.getByTestId("pj-pub-llm").check();
    await page.getByTestId("pj-pub-draft").click();
    await expect(page.getByTestId("pj-pub-llm-note")).toHaveAttribute("data-state", "unavailable");
    await expect(page.getByTestId("pj-pub-title")).toHaveCount(3);
  });

  await test.step("a thumbnail: moments, a shape, a text plate, then the picture and its download", async () => {
    await expect(page.getByTestId("pj-pub-moment").first()).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId("pj-pub-thumb-spec")).toContainText("3840×2160");
    await page.getByTestId("pj-pub-kind-short").click();
    await expect(page.getByTestId("pj-pub-thumb-spec")).toContainText("2160×3840");
    await page.getByTestId("pj-pub-kind-video").click();
    await expect(page.getByTestId("pj-pub-thumb-spec")).toContainText("3840×2160");
    await expect(page.getByTestId("pj-pub-moment").first()).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("pj-pub-thumb-text").fill("Why the cache moved");
    const request = jobRequest();
    await page.getByTestId("pj-pub-thumb-create").click();
    const body: { kind: string; params: { atMs: number; kind: string; text: string } } = (await request).postDataJSON();
    expect(body.kind).toBe("thumbnail");
    expect(body.params).toMatchObject({ kind: "video", text: "Why the cache moved" });

    await expect(page.getByTestId("pj-pub-thumb-img")).toBeVisible({ timeout: 180_000 });
    const href = (await page.getByTestId("pj-pub-thumb-download").getAttribute("href")) ?? "";
    expect(await page.getByTestId("pj-pub-thumb-download").getAttribute("download")).toBe("thumbnail-video.jpg");
    const response = await context.request.get(href);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("image/jpeg");
    const file = path.join(scratch, "thumbnail.jpg");
    await writeFile(file, await response.body());
    expect(probe(file, "stream=width,height")).toBe("3840,2160");
    // the same file is in the exports list
    await expect(page.locator('[data-testid="pj-ex-row"][data-preset="thumbnail-video"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="pj-ex-row"][data-preset="thumbnail-video"]')).toContainText("Thumbnail 16:9");
  });

  await test.step("the screen follows the language", async () => {
    await page.getByTestId("lang-pl").click();
    await expect(page.getByTestId("pj-cl-suggest")).toHaveText("Zaproponuj ponownie");
    await expect(page.getByTestId("pj-pub-draft")).toHaveText("Przygotuj tytuł i opis");
    await expect(page.getByTestId("pj-ex-clean-note")).toContainText("domyślnie wyłączone");
  });

  await context.close();
});

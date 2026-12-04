import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, test, type Browser } from "@playwright/test";
import { E2E_DATA_DIR, E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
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
  test.setTimeout(840_000);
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

  const cards = page.getByTestId("pj-cl-card");
  const savedCards = page.locator('[data-testid="pj-cl-card"][data-kind="saved"]');
  const more = page.getByTestId("pj-cl-more");
  const cardById = (id: string | null) => page.locator(`[data-testid="pj-cl-card"][data-id="${id}"]`);
  const wordAt = (index: number) => page.locator(`.w[data-i="${index}"]`);
  /** The model controls sit in the "More" menu: open it, look or click, and close it again so its pop-up does not cover the board. */
  const inMore = async (act: () => Promise<void>): Promise<void> => {
    await more.locator("summary").click();
    await act();
    await more.locator("summary").click();
  };
  interface StoredClip {
    id: string;
    name: string;
    preset: string;
    hook?: string;
    segments?: { s: number; e: number }[];
    style?: Record<string, unknown>;
  }
  const storedClips = async (): Promise<StoredClip[]> => {
    const file: { clips: StoredClip[] } = JSON.parse(await readFile(path.join(projectDir, "clips.json"), "utf8"));
    return file.clips;
  };

  await test.step("proposals are there without a click, the first one open with its reasons and fragment; the model is off and says why", async () => {
    await openStep(page, "shorts");
    // the transcript was rewritten after the job made its proposals: the server noticed and the page is shown the new ones
    await expect(card).toBeVisible();
    await expect(page.getByTestId("pj-cl-suggest")).toHaveText("Propose again");
    await expect(page.getByTestId("pj-cl-llm-note")).toHaveCount(0);
    // the first short opens by itself: the editor says why it was proposed, where it lies and what its hook would be
    await expect(card).toHaveAttribute("data-s", "proposal");
    await expect(card).toHaveAttribute("aria-current", "true");
    await expect(card.getByTestId("pj-cl-card-why")).toBeVisible();
    await expect(page.getByTestId("pj-cl-review")).toBeVisible();
    await expect(page.getByTestId("pj-cl-why-box").locator("li[data-reason]").first()).toBeVisible();
    await expect(page.getByTestId("pj-cl-meta")).toContainText("Ala");
    await expect(page.getByTestId("pj-cl-seg")).toHaveCount(1);
    await expect(page.getByTestId("pj-cl-hook")).not.toHaveText("");
    await expect(page.getByTestId("pj-cl-foot-save")).toHaveText("Keep and edit");
    await shoot("auto-cards");
    // a server without a model says so before anyone clicks: the priced control is off, with the reason, and the rules' list stays
    await inMore(async () => {
      await expect(page.getByTestId("pj-cl-model-none")).toBeVisible();
      await expect(page.getByTestId("pj-cl-model-ask")).toBeDisabled();
    });
    await expect(page.locator('[data-testid="pj-cl-card"][data-list="rule"]')).not.toHaveCount(0);
    await expect(page.locator('[data-testid="pj-cl-card"][data-list="model"]')).toHaveCount(0);
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(1);
    expect(count).toBeLessThanOrEqual(3);
    await expect(page.getByTestId("pj-cl-filter-all").locator("b")).toHaveText(String(count));
    // a discard takes the card off at once and offers to bring it back; the server is told when the message is closed
    const gone = await card.getAttribute("data-id");
    await card.getByTestId("pj-cl-discard").click();
    await expect(cards).toHaveCount(count - 1);
    await page.getByTestId("pj-cl-toast-discarded").getByTestId("pj-cl-undo-discard").click();
    await expect(cards).toHaveCount(count);
    await expect(cardById(gone)).toHaveCount(1);
    const told = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/clips/proposals/discard"));
    await cardById(gone).getByTestId("pj-cl-discard").click();
    await expect(cardById(gone)).toHaveCount(0);
    await page.getByTestId("pj-cl-toast-discarded").getByTestId("sb-toast-close").click();
    await told;
    // the discard persists across a reload
    await page.reload();
    await openStep(page, "shorts");
    await expect(page.getByTestId("pj-cl-suggest")).toBeVisible();
    await expect(cardById(gone)).toHaveCount(0);
    // propose again brings the best of the rest (never the discarded one)
    await page.getByTestId("pj-cl-suggest").click();
    await expect(page.getByTestId("pj-cl-searching")).toBeHidden({ timeout: 30_000 });
    await expect(cardById(gone)).toHaveCount(0);
    // the fixture has one proposal and the next steps need it: dropping the stored file makes the server compute the list again
    await rm(path.join(projectDir, "shorts-proposals.json"));
    await page.reload();
    await openStep(page, "shorts");
    await expect(card).toBeVisible();
    await expect(cardById(gone)).toHaveCount(1);
  });

  await test.step("the start and the end move to a word picked in the transcript; a fragment under two seconds is refused", async () => {
    await card.getByTestId("pj-cl-card-name").click();
    const start = Number(await card.getAttribute("data-start"));
    const end = Number(await card.getAttribute("data-end"));
    const firstWord = SCRIPT_WORDS.findIndex((word) => word.s >= start);
    const lastWord = SCRIPT_WORDS.findLastIndex((word) => word.e <= end);
    // the transcript column follows the open short: it marks its words and offers the two buttons
    await expect(page.getByTestId("pj-tr-range")).toBeVisible();
    await expect(page.locator(".w.edge-s")).toHaveCount(1);
    await expect(page.locator(".w.edge-e")).toHaveCount(1);
    await wordAt(firstWord + 2).click();
    await page.getByTestId("pj-tr-range-start").click();
    await expect.poll(async () => Number(await card.getAttribute("data-start"))).toBe(SCRIPT_WORDS[firstWord + 2]?.s);
    expect(Number(await card.getAttribute("data-end"))).toBe(SCRIPT_WORDS[lastWord]?.e);
    await expect(wordAt(firstWord + 2)).toHaveClass(/\bedge-s\b/);
    await wordAt(firstWord).click();
    await page.getByTestId("pj-tr-range-start").click();
    await expect.poll(async () => Number(await card.getAttribute("data-start"))).toBe(SCRIPT_WORDS[firstWord]?.s);
    await wordAt(lastWord - 2).click();
    await page.getByTestId("pj-tr-range-end").click();
    await expect.poll(async () => Number(await card.getAttribute("data-end"))).toBe(SCRIPT_WORDS[lastWord - 2]?.e);
    await wordAt(lastWord).click();
    await page.getByTestId("pj-tr-range-end").click();
    await expect.poll(async () => Number(await card.getAttribute("data-end"))).toBe(SCRIPT_WORDS[lastWord]?.e);
    // a start right at the end would leave less than two seconds: the page says so and changes nothing
    await wordAt(lastWord).click();
    await page.getByTestId("pj-tr-range-start").click();
    await expect(page.getByTestId("pj-tr-range-error")).toContainText("at least 2 s");
    expect(Number(await card.getAttribute("data-start"))).toBe(SCRIPT_WORDS[firstWord]?.s);
  });

  await test.step("the open short is shown in the preview column, which is not the board's business", async () => {
    await expect(page.getByTestId("pj-sp-transport")).toBeVisible();
  });

  await test.step("a compilation in the model's order: fragments, hook, a stale list, a discard with undo, approve with the fragments in order, hand-off to the render", async () => {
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
      const asked: { llm?: boolean } | null = post ? route.request().postDataJSON() : null;
      if (asked && asked.llm !== true) {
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
    await inMore(async () => {
      await expect(page.getByTestId("pj-cl-model-cost")).toContainText("about 0.17 USD");
      await expect(page.getByTestId("pj-cl-model-cost")).toContainText("at most 0.51 USD");
      await expect(page.getByTestId("pj-cl-model-cost")).toContainText("estimate");
      await expect(page.getByTestId("pj-cl-model-remote")).toBeVisible();
      await expect(page.getByTestId("pj-cl-model-replaces")).toHaveCount(0);
      await shoot("priced-model-control");
    });
    expect(modelRequests).toBe(0);
    await inMore(async () => {
      await page.getByTestId("pj-cl-model-ask").click();
      await expect(page.getByTestId("pj-cl-llm-note")).toHaveAttribute("data-state", "used");
    });
    expect(modelRequests).toBe(1);
    // the model's list comes beside the rules' proposals, not instead of them; the next click would replace it, and the menu says so
    const compilation = page.locator('[data-testid="pj-cl-card"][data-list="model"]');
    await expect(compilation).toHaveCount(1);
    await expect(page.locator('[data-testid="pj-cl-card"][data-list="rule"]')).not.toHaveCount(0);
    await expect(page.getByTestId("pj-cl-model-made")).toBeVisible();
    await expect(page.getByTestId("pj-cl-model-stale")).toHaveCount(0);
    await inMore(() => expect(page.getByTestId("pj-cl-model-replaces")).toContainText("replaces the model's list"));
    // open it: the hook, the two fragments in the model's order (the later one in the recording first)
    const first = parts[0] as { s: number; e: number };
    const second = parts[1] as { s: number; e: number };
    await expect(compilation).toHaveAttribute("data-segments", "2");
    await compilation.getByTestId("pj-cl-card-name").click();
    await expect(compilation).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("pj-cl-hook")).toContainText("Nobody expected it.");
    await expect(page.getByTestId("pj-cl-meta")).toContainText("2 fragments");
    const fragments = page.getByTestId("pj-cl-seg");
    await expect(fragments).toHaveCount(2);
    await expect(fragments.first()).toHaveAttribute("data-start", String(first.s));
    await expect(fragments.nth(1)).toHaveAttribute("data-start", String(second.s));
    await shoot("model-compilation");
    // each fragment has its own edges: a word picked in the transcript moves the fragment it lies in
    const insideSecond = SCRIPT_WORDS.findIndex((word) => word.s >= second.s) + 2;
    await wordAt(insideSecond).click();
    await page.getByTestId("pj-tr-range-start").click();
    await expect(fragments.nth(1)).toHaveAttribute("data-start", String(SCRIPT_WORDS[insideSecond]?.s));
    await expect(fragments.first()).toHaveAttribute("data-start", String(first.s));
    // the episode is edited after the list was made: a cut inside the model's first fragment. The list stays, beside the rules' own, says so in
    // words, and marks the proposal that now crosses the cut; reload and "Propose again" neither remove it nor ask the model again
    const edlNow: { rev: number } = await (await page.request.get(`/api/sessions/${SID}/project/edl`, { headers: { authorization: `Bearer ${token}` } })).json();
    const cutAt = { s: first.s + 1500, e: first.s + 2500 };
    const cutSaved = await page.request.put(`/api/sessions/${SID}/project/edl`, { headers: { authorization: `Bearer ${token}` }, data: { baseRev: edlNow.rev, removed: [cutAt] } });
    expect(cutSaved.ok()).toBe(true);
    await page.reload();
    await openStep(page, "shorts");
    await expect(page.locator('[data-testid="pj-cl-card"][data-list="rule"]')).not.toHaveCount(0);
    await expect(page.getByTestId("pj-cl-model-stale")).toContainText("edited after this list was made");
    await expect(page.getByTestId("pj-cl-model-stale")).toHaveAttribute("data-outdated", "1");
    await expect(page.getByTestId("pj-cl-model-stale")).toContainText("The model was not asked again");
    await expect(compilation.getByTestId("pj-cl-outdated")).toContainText("cuts into this proposal");
    await shoot("model-list-after-edit");
    await shootPl("model-list-after-edit", async () => {
      await expect(page.getByTestId("pj-cl-model-stale")).toBeVisible();
      await page.getByTestId("pj-cl-model-stale").scrollIntoViewIfNeeded();
    });
    await page.getByTestId("pj-cl-suggest").click();
    await expect(page.getByTestId("pj-cl-searching")).toBeHidden({ timeout: 30_000 });
    await expect(compilation).toHaveCount(1);
    await expect(compilation.getByTestId("pj-cl-outdated")).toBeVisible();
    expect(modelRequests).toBe(1);
    // a discard of a model proposal can be undone, and once the message is closed it persists like a rules one, across a reload
    await compilation.getByTestId("pj-cl-discard").click();
    await expect(compilation).toHaveCount(0);
    await page.getByTestId("pj-cl-toast-discarded").getByTestId("pj-cl-undo-discard").click();
    await expect(compilation).toHaveCount(1);
    const told = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/clips/proposals/discard"));
    await compilation.getByTestId("pj-cl-discard").click();
    await expect(compilation).toHaveCount(0);
    await page.getByTestId("pj-cl-toast-discarded").getByTestId("sb-toast-close").click();
    await told;
    await page.reload();
    await openStep(page, "shorts");
    await expect(page.getByTestId("pj-cl-model-empty")).toBeVisible();
    await expect(compilation).toHaveCount(0);
    // the next priced click replaces the list: a new, current one
    await inMore(() => page.getByTestId("pj-cl-model-ask").click());
    await expect(compilation).toHaveCount(1);
    await expect(page.getByTestId("pj-cl-model-stale")).toHaveCount(0);
    expect(modelRequests).toBe(2);
    const undone = await page.request.put(`/api/sessions/${SID}/project/edl`, { headers: { authorization: `Bearer ${token}` }, data: { baseRev: edlNow.rev + 1, removed: [] } });
    expect(undone.ok()).toBe(true);
    // approve: the saved short keeps the fragments in order and the hook, and stays open as the editor of an approved short
    await compilation.getByTestId("pj-cl-card-name").click();
    await page.getByTestId("pj-cl-foot-save").click();
    const saved = savedCards.filter({ hasText: "The cache story, backwards" });
    await expect(saved).toHaveCount(1);
    await expect(saved).toHaveAttribute("data-s", "approved");
    await expect(saved).toHaveAttribute("data-segments", "2");
    await expect(saved).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("pj-cl-toast-kept")).toBeVisible();
    await expect(page.getByTestId("pj-cl-name")).toHaveValue("The cache story, backwards");
    await expect(page.getByTestId("pj-cl-hook-text")).toHaveValue("Nobody expected it.");
    await expect(page.getByTestId("pj-cl-meta")).toContainText("2 fragments");
    // the saved short took the place of the proposal, which is not offered twice
    await expect(compilation).toHaveCount(0);
    // the format is one tile; changing it does not rebuild the rest of the editor
    await page.getByTestId("pj-cl-format-square").click();
    await expect(page.getByTestId("pj-cl-format-square")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("pj-cl-format-vertical").click();
    await expect(page.getByTestId("pj-cl-format-vertical")).toHaveAttribute("aria-pressed", "true");
    const savedId = (await saved.getAttribute("data-id")) ?? "";
    await expect.poll(async () => (await storedClips()).find((clip) => clip.id === savedId)?.preset).toBe("vertical-1080p30");
    const kept = (await storedClips()).find((clip) => clip.id === savedId);
    expect(kept?.hook).toBe("Nobody expected it.");
    expect(kept?.segments?.[0]?.s).toBe(first.s);
    // the hand-off: rendering it sends the fragments in order (the request is stopped here; the render itself is tested on the server)
    await page.route("**/project/jobs", (route) => route.abort());
    // the effects controls have their defaults (only the hook card is on); a compilation can pick its joins, the others do not
    await page.getByTestId("pj-cl-fx").locator("> summary").click();
    await expect(page.getByTestId("pj-cl-fx-hook")).toBeChecked();
    await expect(page.getByTestId("pj-cl-fx-pushin")).not.toBeChecked();
    await expect(page.getByTestId("pj-cl-fx-join-cut")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("pj-cl-fx-join-crossfade").click();
    await expect(page.getByTestId("pj-cl-fx-join-crossfade")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("pj-cl-fx-pushin").check();
    await page.getByTestId("pj-cl-fx-endcard").check();
    const renderRequest = jobRequest();
    await page.getByTestId("pj-cl-render").click();
    const renderBody: { kind: string; params: { effects: unknown; segments: { s: number; e: number }[]; range?: unknown; clip: string; preset: string } } = (await renderRequest).postDataJSON();
    expect(renderBody.kind).toBe("render");
    expect(renderBody.params).toMatchObject({ preset: "vertical-1080p30", clip: savedId });
    expect(renderBody.params.segments[0]?.s).toBe(first.s);
    expect(renderBody.params.range).toBeUndefined();
    expect(renderBody.params.effects).toEqual({
      hook: "Nobody expected it.",
      transitions: "crossfade",
      pushIn: true,
      progressBar: false,
      endCard: { title: "The cache story, backwards", line: "Full episode in the description" },
      hookMs: 2000,
      audioFade: false,
      accent: null,
    });
    // the choices were saved with the short: after a reload, and in the stored file the render and other server code read
    await page.reload();
    await openStep(page, "shorts");
    const again = savedCards.filter({ hasText: "The cache story, backwards" });
    await again.getByTestId("pj-cl-card-name").click();
    await page.getByTestId("pj-cl-fx").locator("> summary").click();
    await expect(page.getByTestId("pj-cl-fx-join-crossfade")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("pj-cl-fx-pushin")).toBeChecked();
    await expect(page.getByTestId("pj-cl-fx-endcard")).toBeChecked();
    await expect(page.getByTestId("pj-cl-fx-progress")).not.toBeChecked();
    expect((await storedClips()).find((clip) => clip.id === savedId)?.style).toEqual({ hookCard: true, captions: null, transitions: "crossfade", pushIn: true, progressBar: false, endCard: true });
    // the hook text: edit it, and it is the one the render takes; empty means no hook card
    await page.getByTestId("pj-cl-hook-text").fill("A hook I wrote myself");
    await page.getByTestId("pj-cl-hook-text").blur();
    await expect(page.getByTestId("pj-cl-hook-count")).toHaveText("21/70");
    await expect.poll(async () => (await storedClips()).find((clip) => clip.id === savedId)?.hook).toBe("A hook I wrote myself");
    await expect(page.getByTestId("pj-cl-hook-text")).toHaveAttribute("maxlength", "70");
    const hookRequest = jobRequest();
    await page.getByTestId("pj-cl-render").click();
    const hookBody: { params: { effects: { hook: unknown } } } = (await hookRequest).postDataJSON();
    expect(hookBody.params.effects.hook).toBe("A hook I wrote myself");
    await page.getByTestId("pj-cl-hook-text").fill("");
    await page.getByTestId("pj-cl-hook-text").blur();
    await expect.poll(async () => (await storedClips()).find((clip) => clip.id === savedId)?.hook).toBe("");
    const emptyRequest = jobRequest();
    await page.getByTestId("pj-cl-render").click();
    const emptyBody: { params: { effects: { hook: unknown } } } = (await emptyRequest).postDataJSON();
    expect(emptyBody.params.effects.hook).toBe(false);
    await page.unroute("**/project/jobs");
    await page.unroute("**/project/clips/suggest");
    await page.unroute("**/project/clips/proposals");
    // removing asks nothing; the message takes it back with everything the short had, and the removal is final once it is closed
    await page.getByTestId("pj-cl-delete").click();
    await expect(again).toHaveCount(0);
    await page.getByTestId("pj-cl-toast-deleted").getByTestId("pj-cl-undo-delete").click();
    await expect(again).toHaveCount(1);
    await expect(again).toHaveAttribute("data-segments", "2");
    await again.getByTestId("pj-cl-card-name").click();
    await page.getByTestId("pj-cl-delete").click();
    await expect(again).toHaveCount(0);
    await expect(savedCards).toHaveCount(0);
    await page.getByTestId("pj-cl-toast-deleted").getByTestId("sb-toast-close").click();
    await expect.poll(async () => (await storedClips()).length).toBe(0);
    // back to the rule-based list for the steps that follow: the model's list is dropped from the stored file, as this fixture has no model
    const proposalsFile = JSON.parse(await readFile(path.join(projectDir, "shorts-proposals.json"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(projectDir, "shorts-proposals.json"), JSON.stringify({ ...proposalsFile, model: null }));
    await page.reload();
    await openStep(page, "shorts");
    await page.getByTestId("pj-cl-suggest").click();
    await expect(card).toHaveAttribute("data-segments", "1");
    await expect(card).toHaveAttribute("data-list", "rule");
  });

  await test.step("approve the proposal; it survives a reload with the vertical preset and the clean captions", async () => {
    await card.getByTestId("pj-cl-card-name").click();
    await card.getByTestId("pj-cl-save").click();
    await expect(savedCards).toHaveCount(1);
    await expect(savedCards).toHaveAttribute("data-s", "approved");
    await expect(page.getByTestId("pj-cl-toast-kept")).toBeVisible();
    await expect(page.getByTestId("pj-cl-format-vertical")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("pj-cl-cap-clean")).toHaveAttribute("aria-pressed", "true");
    // the proposal is not offered a second time next to the short made from it
    await expect(cardById(await savedCards.getAttribute("data-id"))).toHaveCount(1);
    await page.reload();
    await openStep(page, "shorts");
    await expect(savedCards).toHaveCount(1);
    await expect(savedCards).toHaveAttribute("data-s", "approved");
  });

  await test.step("the effects: the style tiles and the switches say the same thing, and the stored style is the default again when they are", async () => {
    await savedCards.getByTestId("pj-cl-card-name").click();
    await page.getByTestId("pj-cl-fx").locator("> summary").click();
    await expect(page.getByTestId("pj-cl-style-clean")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("pj-cl-fx-progress").check();
    await page.getByTestId("pj-cl-fx-pushin").check();
    await expect.poll(async () => (await storedClips())[0]?.style).toMatchObject({ pushIn: true, progressBar: true });
    // a hook, a slow zoom and a progress bar is the "Dynamic" tile
    await expect(page.getByTestId("pj-cl-style-dynamic")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("pj-cl-style-none").click();
    await expect(page.getByTestId("pj-cl-fx-hook")).not.toBeChecked();
    await expect(page.getByTestId("pj-cl-fx-pushin")).not.toBeChecked();
    await expect(page.getByTestId("pj-cl-fx-progress")).not.toBeChecked();
    await page.getByTestId("pj-cl-style-clean").click();
    await expect(page.getByTestId("pj-cl-fx-hook")).toBeChecked();
    await expect(page.getByTestId("pj-cl-fx-pushin")).not.toBeChecked();
    // back to the defaults: the server keeps no style for them
    await expect.poll(async () => (await storedClips())[0]?.style).toBeUndefined();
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

  let shortExportDir = "";
  await test.step("render the saved clip: vertical, captions, its own range; a change after the render is told; the file is in the exports and in the preview column", async () => {
    await openStep(page, "shorts");
    const id = (await savedCards.getAttribute("data-id")) ?? "";
    expect(id).toMatch(/^clip-\d+-\d+$/);
    // the server keeps the preview copies while the episode has shorts in work, so they are removed by hand here (the Details step does the same);
    // the board says so and offers the way back, and a render does not need them
    const dropped = await page.request.delete(`/api/sessions/${SID}/project/cache`, { headers: { authorization: `Bearer ${token}` }, data: { scope: "proxies" } });
    expect(dropped.ok()).toBe(true);
    await page.reload();
    await openStep(page, "shorts");
    await savedCards.getByTestId("pj-cl-card-name").click();
    await expect(page.getByTestId("pj-cl-recovery")).toBeVisible();
    await expect(page.getByTestId("pj-cl-prepare")).toBeEnabled();
    await expect(page.getByTestId("pj-cl-render")).toBeEnabled();
    await page.getByTestId("pj-cl-cap-bold-box").click();
    await expect(page.getByTestId("pj-cl-cap-bold-box")).toHaveAttribute("aria-pressed", "true");
    // one stretch has no joins: the choice of joins is not offered, and the defaults add the hook card only
    await page.getByTestId("pj-cl-fx").locator("> summary").click();
    await expect(page.getByTestId("pj-cl-fx-join-crossfade")).toHaveCount(0);
    const request = jobRequest();
    await page.getByTestId("pj-cl-render").click();
    const body: { kind: string; params: { preset: string; captions: { style: string }; effects: Record<string, unknown>; range: { s: number; e: number }; clip: string } } = (await request).postDataJSON();
    expect(body.kind).toBe("render");
    expect(body.params.preset).toBe("vertical-1080p30");
    expect(body.params.captions).toEqual({ style: "bold-box" });
    expect(body.params.effects).toMatchObject({ transitions: "cut", pushIn: false, progressBar: false, endCard: false });
    expect(body.params.clip).toBe(id);
    expect(id).toBe(`clip-${body.params.range.s}-${body.params.range.e}`);

    // the card follows the job to "Ready", and only a file that exists makes it ready
    await expect(savedCards).toHaveAttribute("data-s", "done", { timeout: 240_000 });
    await expect(page.getByTestId("pj-cl-state")).toHaveText("Ready");
    await expect(page.getByTestId("pj-cl-current")).toBeVisible();
    // "Download MP4" is a real link to the file, named after the short; it sits in the preview column
    const download = page.getByTestId("pj-sh-download");
    await expect(download).toBeVisible();
    expect(await download.getAttribute("download")).toMatch(/\.mp4$/);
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
    const linked = await context.request.get((await download.getAttribute("href")) ?? "");
    expect(linked.status()).toBe(200);
    // the subtitle files sit next to the video
    shortExportDir = path.join(projectDir, "exports", (await exported.getAttribute("data-id")) ?? "");
    await access(path.join(shortExportDir, `export-vertical-1080p30-${id}.srt`));
    await access(path.join(shortExportDir, `export-vertical-1080p30-${id}.vtt`));
    // a change after the render is told, not hidden: the card and the foot say the file shows the previous version, and the way to a new one is one click
    await page.getByTestId("pj-cl-cap-minimal").click();
    await expect(savedCards.getByTestId("pj-cl-changed")).toBeVisible();
    await expect(page.getByTestId("pj-cl-changed-banner")).toBeVisible();
    await expect(page.getByTestId("pj-cl-render")).toContainText("Render again");
    await page.getByTestId("pj-cl-cap-bold-box").click();
    await expect(savedCards.getByTestId("pj-cl-changed")).toHaveCount(0);
    await expect(page.getByTestId("pj-cl-current")).toBeVisible();
  });

  await test.step("the preview files are made again from the board, and the board stops asking for them", async () => {
    await expect(page.getByTestId("pj-cl-recovery")).toBeVisible();
    await page.getByTestId("pj-cl-prepare").click();
    await expect(page.getByTestId("pj-cl-recovery")).toBeHidden({ timeout: 120_000 });
  });

  await test.step("the full edit: offered only when the server names a renderer; one click, progress, the file in the exports, a failure says why", async () => {
    await openStep(page, "shorts");
    const id = (await savedCards.getAttribute("data-id")) ?? "";
    // a server without STUDIO_RENDER_COMMAND says so in the project state (settings.studioRender) and the page offers nothing
    await page.route("**/api/sessions/*/project", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const state = await response.json();
      await route.fulfill({ response, json: { ...state, settings: { ...state.settings, studioRender: false } } });
    });
    await page.reload();
    await openStep(page, "shorts");
    await savedCards.getByTestId("pj-cl-card-name").click();
    await expect(page.getByTestId("pj-cl-current")).toBeVisible();
    await expect(page.getByTestId("pj-cl-studio")).toHaveCount(0);
    await expect(page.getByTestId("pj-cl-studio-start")).toHaveCount(0);
    // and no sentence of the editor speaks of it
    await expect(page.getByTestId("pj-cl-editor")).not.toContainText(/studio renderer|full edit|pełny montaż/i);
    await page.unroute("**/api/sessions/*/project");
    // with a renderer named (the e2e server names a stand-in worker): the offer, folded in the editor, with its one line and the 3D card switch
    await page.reload();
    await openStep(page, "shorts");
    await savedCards.getByTestId("pj-cl-card-name").click();
    await page.getByTestId("pj-cl-studio-fold").locator("> summary").click();
    const offer = page.getByTestId("pj-cl-studio");
    await expect(offer).toBeVisible();
    await expect(page.getByTestId("pj-cl-studio-hint")).toContainText("minutes");
    await expect(page.getByTestId("pj-cl-studio-3d")).toBeChecked();
    await shoot("full-edit-offer");
    const request = jobRequest();
    await page.getByTestId("pj-cl-studio-start").click();
    const body: { kind: string; params: { clip: string; card3d: boolean } } = (await request).postDataJSON();
    expect(body.kind).toBe("short-studio-render");
    expect(body.params).toEqual({ clip: id, card3d: true });
    await expect(page.getByTestId("pj-cl-studio-download")).toBeVisible({ timeout: 180_000 });
    const exported = page.locator('[data-testid="pj-ex-row"][data-preset="studio-short"]');
    await expect(exported).toHaveCount(1);
    const response = await context.request.get((await exported.getByTestId("pj-ex-download").getAttribute("href")) ?? "");
    expect(response.status()).toBe(200);
    const file = path.join(scratch, "studio-short.mp4");
    await writeFile(file, await response.body());
    expect(probe(file, "stream=width,height")).toBe("1080,1920");
    await shoot("full-edit-done");
  });

  await test.step("a removed file is told, not hidden, and \"Render approved\" queues every short that waits for a file", async () => {
    await openStep(page, "shorts");
    const id = (await savedCards.getAttribute("data-id")) ?? "";
    // the file of the first short is gone from the server's disk: the short is not "ready" any more, and it can be rendered again
    await rm(path.join(shortExportDir, `export-vertical-1080p30-${id}.mp4`));
    // two more approved shorts, saved the way the board saves them
    const headers = { authorization: `Bearer ${token}` };
    const stored: { rev: number; clips: Record<string, unknown>[] } = await (await page.request.get(`/api/sessions/${SID}/project/clips`, { headers })).json();
    const extra = [2, 3].map((index) => {
      const s = Math.round((SPOKEN_SEC[index]?.[0] ?? 0) * 1000);
      const e = Math.round((SPOKEN_SEC[index]?.[1] ?? 0) * 1000);
      return { id: `clip-${s}-${e}`, parentSid: SID, s, e, preset: "vertical-1080p30", name: `Short ${index}` };
    });
    const put = await page.request.put(`/api/sessions/${SID}/project/clips`, { headers, data: { baseRev: stored.rev, clips: [...stored.clips, ...extra] } });
    expect(put.ok()).toBe(true);
    await page.reload();
    await openStep(page, "shorts");
    await expect(savedCards).toHaveCount(3);
    const removed = cardById(id);
    await expect(removed).toHaveAttribute("data-s", "deleted");
    await removed.getByTestId("pj-cl-card-name").click();
    await expect(page.getByTestId("pj-cl-state")).toHaveText("File removed");
    await expect(page.getByTestId("pj-cl-deleted")).toBeVisible();
    await expect(page.getByTestId("pj-cl-render")).toBeEnabled();
    // one click queues all that wait for a file; the message says how many
    await expect(page.getByTestId("pj-cl-render-all")).toHaveText("Render approved (3)");
    await page.getByTestId("pj-cl-render-all").click();
    await expect(page.getByTestId("pj-cl-toast-batch")).toContainText("3 shorts queued");
    await expect(page.locator('[data-testid="pj-cl-card"][data-kind="saved"][data-s="done"]')).toHaveCount(3, { timeout: 360_000 });
    await expect(page.getByTestId("pj-cl-render-all")).toBeHidden();
    // the "Ready" filter lists the three, and nothing that is only a proposal
    await page.getByTestId("pj-cl-filter-done").click();
    await expect(cards).toHaveCount(3);
    await page.getByTestId("pj-cl-filter-all").click();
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

  await test.step("a title and description draft by the rules, copyable; where no model is configured the model controls are off, with the reason", async () => {
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm", "pj-pub-hooks-llm"]) {
      await expect(page.getByTestId(control)).toBeDisabled();
      await expect(page.getByTestId(`${control}-hint`)).toHaveAttribute("data-state", "none");
    }
    await page.getByTestId("pj-pub-draft").click();
    await expect(page.getByTestId("pj-pub-title")).toHaveCount(3);
    await expect(page.getByTestId("pj-pub-description")).toHaveValue(/00:00/);
    await expect(page.getByTestId("pj-pub-llm-note")).toHaveCount(0);
    const title = await page.getByTestId("pj-pub-title").first().inputValue();
    expect(title.length).toBeGreaterThan(5);
    await page.getByTestId("pj-pub-title-copy").first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(title);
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

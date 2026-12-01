import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, test, type Browser } from "@playwright/test";
import { E2E_SECRET } from "../../playwright.config.js";
import { issueToken } from "../../src/server/tokens.js";
import type { TranscriptFile } from "../../src/shared/transcript.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { openFold, openStep } from "../support/project-page.js";
import { script } from "../support/talk.js";

// The language model is never called without a click on a control that names it. The collector here is a second one, started by the
// spec with a language model configured: the model is a stand-in server of this file that counts every request it gets. The step
// "Okładka i tekst" is opened, its frames are made, two frames are picked, the page is reloaded: the stand-in saw nothing. Then the
// controls are pressed, one request each. What the model made is kept with the project: after a reload and "Odśwież" it is still there,
// said to be the model's, with the time; the switch to the rules and back, the estimate and the reload cost no request; an edit of the
// episode is reported in words; a second click replaces; throwing a result away is a button of its own.
const SID = "model-click-e2e-0001";
const PID = "p1-ala";
const DURATION_SEC = 40;
const PORT = Number(process.env.E2E_PORT ?? 18750) + 11;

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
const SPOKEN_SEC: [number, number][] = [];
let sentenceStart = 0;
SCRIPT_WORDS.forEach((word, index) => {
  if (!word.t.endsWith(".")) return;
  SPOKEN_SEC.push([(SCRIPT_WORDS[sentenceStart]?.s ?? 0) / 1000, word.e / 1000]);
  sentenceStart = index + 1;
});

let browser: Browser;
let scratch = "";
let dataDir = "";
let collector: ChildProcess | undefined;
let standIn: Server | undefined;
/** The description of the model's draft as it was before the episode was edited. */
let descriptionBeforeEdit = "";
/** Every request the stand-in model server received. */
const modelRequests: string[] = [];

test.beforeAll(async () => {
  browser = process.env.E2E_CDP_URL ? await chromium.connectOverCDP(process.env.E2E_CDP_URL) : await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined });
  scratch = await mkdtemp(path.join(tmpdir(), "syncrecord-model-click-"));
  dataDir = path.join(scratch, "data");
  await mkdir(dataDir, { recursive: true });

  standIn = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: { content: string }[] };
      const system = body.messages[0]?.content ?? "";
      const user = body.messages[1]?.content ?? "";
      modelRequests.push(`${request.method} ${request.url} ${system.slice(0, 40)}`);
      let answer: unknown = { hooks: ["Stand-in hook one", "Stand-in hook two", "Stand-in hook three"] };
      if (system.includes("title the chapters")) answer = { titles: (user.match(/### Chapter \d+/gu) ?? []).map((_, index) => `Rozdział modelu ${index + 1}`) };
      else if (system.includes("plan the picture")) answer = { segments: [{ i: 0, layout: "solo", highlight: "Stand-in highlight" }] };
      else if (system.includes("YouTube metadata")) answer = { titles: ["Tytuł z modelu jeden", "Tytuł z modelu dwa", "Tytuł z modelu trzy"], summary: "Opis napisany przez stand-in.", tags: ["stand-in"] };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(answer) } }] }));
    });
  });
  await new Promise<void>((resolve) => standIn?.listen(0, "127.0.0.1", resolve));
  const modelUrl = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`;

  const speech = path.join(scratch, "speech.wav");
  const windows = SPOKEN_SEC.map(([from, to]) => `between(t,${from},${to})`).join("+");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000:duration=${DURATION_SEC}`, "-af", `volume=0:enable='1-(${windows})'`, speech]);
  await makeSyntheticSession({ sessionId: SID, storageDir: dataDir, durationSec: DURATION_SEC, participants: [{ name: "Ala", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioFile: speech }], eventsMs: [4000, 15_000, 28_000], cameraSize: "640x360" });

  // a collector of its own, with the stand-in as its language model (no conversation: the editor does not need one)
  collector = spawn("node", ["dist/server/index.js"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(PORT),
      TOKEN_SIGNING_SECRET: E2E_SECRET,
      STORAGE_DRIVER: "local",
      STORAGE_LOCAL_DIR: dataDir,
      ASR_PYTHON: path.resolve("tests/support/fake-asr.sh"),
      POST_MIN_FREE_GB: "0",
      POST_AUTO_PREPARE: "off",
      LOBBY_DEFAULT: "off",
      RATE_LIMIT: "off",
      LLM_URL: modelUrl,
      LLM_MODEL: "stand-in",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    if ((await fetch(`http://127.0.0.1:${PORT}/api/health`).catch(() => null))?.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("the collector did not start");
});

test.afterAll(async () => {
  await browser?.close();
  collector?.kill("SIGTERM");
  await new Promise<void>((resolve) => (standIn ? (standIn.closeAllConnections(), standIn.close(() => resolve())) : resolve()));
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test("with a model configured, opening the cover step, the frames, picking frames and a reload make no model request; the headline control makes one", async () => {
  test.setTimeout(300_000);
  const baseURL = `http://127.0.0.1:${PORT}`;
  const context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 2000 } });
  context.setDefaultTimeout(30_000);
  const token = issueToken(E2E_SECRET, { sid: SID, role: "participant", pid: PID, host: true, exp: Date.now() + 3_600_000 });
  await context.addInitScript(
    ([sid, credentials]) => {
      try {
        localStorage.setItem(`syncrecord.session.${sid}`, JSON.stringify(credentials));
        localStorage.setItem("syncrecord.lang", "pl");
      } catch {
        // an opaque origin (about:blank) has no storage
      }
    },
    [SID, { participantId: PID, participantToken: token, name: "Ala", host: true }] as const,
  );
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.accept());
  const shoot = async (name: string): Promise<void> => {
    const dir = process.env.E2E_SHOTS_DIR;
    if (!dir) return;
    await mkdir(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`) });
  };
  /** The control of the headline ideas lies below the fold of the step: scroll it into view, then shoot. */
  const shootHooks = async (name: string): Promise<void> => {
    await page.getByTestId("pj-pub-hooks-llm").scrollIntoViewIfNeeded();
    await shoot(name);
  };
  const hooksResponse = (method: "GET" | "POST") => page.waitForResponse((response) => response.request().method() === method && response.url().includes("/project/thumbnail/hooks"));

  await test.step("prepare the recordings and give the project a transcript", async () => {
    await page.goto(`/project/${SID}`);
    await page.getByTestId("pj-create").click();
    await openStep(page, "details");
    await page.getByTestId("pj-prepare-again").click();
    await expect(page.getByTestId("pj-conform-status")).toHaveAttribute("data-status", "done", { timeout: 120_000 });
    await openStep(page, "shorts");
    await page.getByTestId("pj-cl-tr-lang").selectOption("en");
    await page.getByTestId("pj-cl-transcribe").click();
    await expect(page.getByTestId("pj-cl-need-transcript")).toBeHidden({ timeout: 120_000 });
    const file = path.join(dataDir, "post", SID, "transcript.json");
    const stub: TranscriptFile = JSON.parse(await readFile(file, "utf8"));
    const first = stub.words[0];
    if (!first) throw new Error("the stand-in transcript has no words");
    await writeFile(file, JSON.stringify({ ...stub, words: SCRIPT_WORDS.map((word) => ({ ...word, src: first.src, pid: first.pid })) }));
    await page.reload();
    // the preparation itself never asked the model either
    expect(modelRequests).toEqual([]);
  });

  await test.step("open Okładka i tekst: the model is configured, its controls are on offer and off by default, the frames and the rules' ideas come", async () => {
    await openStep(page, "cover");
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm"]) {
      await expect(page.getByTestId(control)).toBeEnabled();
      await expect(page.getByTestId(`${control}-hint`)).toHaveAttribute("data-state", "on");
    }
    await expect(page.getByTestId("pj-pub-chapters-text")).toBeVisible();
    await expect(page.getByTestId("pj-pub-moment").first()).toBeVisible({ timeout: 90_000 });
    // the first frame is picked by the page itself and the rules write the ideas for it
    await expect(page.getByTestId("pj-pub-hook-chip").first()).toBeVisible();
    await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "rules");
    await expect(page.getByTestId("pj-pub-hooks-llm")).toBeEnabled();
    await shoot("okladka-model-wylaczony");
    expect(modelRequests).toEqual([]);
  });

  await test.step("pick two other frames: the rules answer each time, the model is not asked", async () => {
    const frames = page.getByTestId("pj-pub-moment");
    expect(await frames.count()).toBeGreaterThanOrEqual(2);
    for (const index of [1, 0]) {
      const answered = hooksResponse("GET");
      await frames.nth(index).click();
      // the page only reads the ideas of a frame: a GET, which has no way to ask the model
      expect((await answered).request().method()).toBe("GET");
      await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "rules");
    }
    expect(modelRequests).toEqual([]);
  });

  await test.step("reload: the same, still no request", async () => {
    await page.reload();
    await openStep(page, "cover");
    await expect(page.getByTestId("pj-pub-moment").first()).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId("pj-pub-hook-chip").first()).toBeVisible();
    await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "rules");
    expect(modelRequests).toEqual([]);
  });

  await test.step("the estimate stands under each button before any click", async () => {
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm", "pj-pub-hooks-llm"]) {
      const cost = page.getByTestId(`${control}-cost`);
      await expect(cost).toBeVisible();
      // the stand-in runs on this machine and has no price set: tokens only, no sum
      await expect(cost).toContainText("tokenów");
      await expect(page.getByTestId(`${control}-made`)).toHaveCount(0);
    }
    await shoot("okladka-szacunki-przed-klikiem");
    expect(modelRequests).toEqual([]);
  });

  await test.step("under each button only the estimate is in view; the rest is behind one closed disclosure that the keyboard opens", async () => {
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm", "pj-pub-hooks-llm"]) {
      // nothing kept yet: one visible line (the estimate), the other facts are in the details
      await expect(page.getByTestId(`${control}-info`).locator("p")).toHaveCount(1);
      const details = page.getByTestId(`${control}-details`);
      await expect(details).toBeVisible();
      await expect(details).not.toHaveJSProperty("open", true);
      for (const hidden of ["sent", "one-click", "cost-why"]) await expect(page.getByTestId(`${control}-${hidden}`)).toBeHidden();
      // the line is short enough not to wrap at 1280 px: one text line high
      const box = await page.getByTestId(`${control}-cost`).boundingBox();
      expect(box?.height ?? 999).toBeLessThan(30);
    }
    await shoot("okladka-krotkie-linie-szczegoly-zamkniete");
    // keyboard: focus the summary, Enter opens, Enter closes; the browser exposes the state of a details element to assistive technology
    const summary = page.getByTestId("pj-pub-llm-details").locator("summary");
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("pj-pub-llm-details")).toHaveJSProperty("open", true);
    await expect(page.getByTestId("pj-pub-llm-sent")).toContainText("Wysyła tekst transkrypcji");
    await expect(page.getByTestId("pj-pub-llm-one-click")).toContainText("Jedno kliknięcie to jedno zapytanie");
    await expect(page.getByTestId("pj-pub-llm-cost-why")).toContainText("nie ma ceny za wywołanie");
    await page.getByTestId("pj-pub-llm-details").scrollIntoViewIfNeeded();
    await shoot("okladka-jeden-przycisk-szczegoly-otwarte");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("pj-pub-llm-details")).not.toHaveJSProperty("open", true);
    expect(modelRequests).toEqual([]);
  });

  await test.step("press the three controls: one request each, the model's results", async () => {
    const answered = hooksResponse("POST");
    await page.getByTestId("pj-pub-hooks-llm").click();
    expect((await answered).request().postDataJSON()).toMatchObject({ llm: true });
    await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "model");
    await expect(page.getByTestId("pj-pub-hook-chip").first()).toHaveText("Stand-in hook one");
    expect(modelRequests).toHaveLength(1);
    await page.getByTestId("pj-pub-chapters-llm").click();
    await expect(page.getByTestId("pj-pub-chapters-text")).toHaveValue(/Rozdział modelu 1/);
    await page.getByTestId("pj-pub-llm").click();
    await expect(page.getByTestId("pj-pub-title").first()).toHaveValue("Tytuł z modelu jeden");
    expect(modelRequests).toHaveLength(3);
    // the chain: the draft was written with the kept chapter titles, no request for titles of its own
    expect(modelRequests.filter((line) => line.includes("title the chapters"))).toHaveLength(1);
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm", "pj-pub-hooks-llm"]) await expect(page.getByTestId(`${control}-made`)).toHaveAttribute("data-showing", "model");
    // a kept result shows its estimate and what a new click replaces, in view, and says in one line that it is the model's
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm", "pj-pub-hooks-llm"]) {
      await expect(page.getByTestId(`${control}-cost`)).toBeVisible();
      await expect(page.getByTestId(`${control}-replaces`)).toContainText("tylko gdy się uda");
      await expect(page.getByTestId(`${control}-made`)).toContainText("Wynik modelu językowego, zrobiony");
    }
    descriptionBeforeEdit = await page.getByTestId("pj-pub-description").inputValue();
    expect(descriptionBeforeEdit).toContain("Chapters:");
  });

  await test.step("reload: the model's results are still there, in words, and the stand-in saw no further request", async () => {
    await page.reload();
    await openStep(page, "cover");
    await expect(page.getByTestId("pj-pub-moment").first()).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId("pj-pub-hook-chip").first()).toHaveText("Stand-in hook one");
    await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "model");
    await expect(page.getByTestId("pj-pub-chapters-text")).toHaveValue(/Rozdział modelu 1/);
    await expect(page.getByTestId("pj-pub-title").first()).toHaveValue("Tytuł z modelu jeden");
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm", "pj-pub-hooks-llm"]) {
      await expect(page.getByTestId(`${control}-made`)).toHaveAttribute("data-showing", "model");
      await expect(page.getByTestId(`${control}-replaces`)).toBeVisible();
    }
    await shoot("okladka-po-odswiezeniu-wyniki-modelu");
    await shootHooks("okladka-po-odswiezeniu-pomysly-na-napis");
    expect(modelRequests).toHaveLength(3);
    // "Odśwież" reads what the server keeps and asks the model nothing
    await page.getByTestId("pj-pub-chapters-refresh").click();
    await expect(page.getByTestId("pj-pub-chapters-text")).toHaveValue(/Rozdział modelu 1/);
    await expect(page.getByTestId("pj-pub-hook-chip").first()).toHaveText("Stand-in hook one");
    expect(modelRequests).toHaveLength(3);
  });

  await test.step("the way back to the rules and again to the model, no request", async () => {
    await page.getByTestId("pj-pub-hooks-llm-switch").click();
    await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "rules");
    await expect(page.getByTestId("pj-pub-hooks-llm-made")).toHaveAttribute("data-showing", "rules");
    await page.getByTestId("pj-pub-chapters-llm-switch").click();
    await expect(page.getByTestId("pj-pub-chapters-text")).not.toHaveValue(/Rozdział modelu/);
    await page.getByTestId("pj-pub-chapters-llm-switch").click();
    await expect(page.getByTestId("pj-pub-chapters-text")).toHaveValue(/Rozdział modelu 1/);
    await page.getByTestId("pj-pub-hooks-llm-switch").click();
    await expect(page.getByTestId("pj-pub-hook-chip").first()).toHaveText("Stand-in hook one");
    // the plain button of the draft is the rules' draft: the page says the rules' result is shown, and the model's stays kept
    await page.getByTestId("pj-pub-draft").click();
    await expect(page.getByTestId("pj-pub-llm-made")).toHaveAttribute("data-showing", "rules");
    await expect(page.getByTestId("pj-pub-title").first()).not.toHaveValue("Tytuł z modelu jeden");
    await page.getByTestId("pj-pub-llm-switch").click();
    await expect(page.getByTestId("pj-pub-title").first()).toHaveValue("Tytuł z modelu jeden");
    expect(modelRequests).toHaveLength(3);
  });

  await test.step("the episode was edited: each place says what no longer fits, and the model is not asked", async () => {
    const token = issueToken(E2E_SECRET, { sid: SID, role: "participant", pid: PID, host: true, exp: Date.now() + 3_600_000 });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const edl = (await (await fetch(`${baseURL}/api/sessions/${SID}/project/edl`, { headers })).json()) as { rev: number };
    const saved = await fetch(`${baseURL}/api/sessions/${SID}/project/edl`, { method: "PUT", headers, body: JSON.stringify({ baseRev: edl.rev, removed: [{ s: 6000, e: 14_000 }] }) });
    expect(saved.ok).toBe(true);
    await page.reload();
    await openStep(page, "cover");
    await expect(page.getByTestId("pj-pub-moment").first()).toBeVisible({ timeout: 90_000 });
    for (const control of ["pj-pub-chapters-llm", "pj-pub-llm"]) {
      const stale = page.getByTestId(`${control}-stale`);
      await expect(stale).toBeVisible();
      await expect(stale).toHaveAttribute("data-edited", "true");
      // one short line in view; the counts and "the model was not asked again" are behind the details
      await expect(stale).not.toContainText("Model nie był pytany ponownie");
      await expect(page.getByTestId(`${control}-stale-more`)).toBeHidden();
      await page.getByTestId(`${control}-details`).locator("summary").click();
      await expect(page.getByTestId(`${control}-stale-more`)).toContainText("Model nie był pytany ponownie");
      await page.getByTestId(`${control}-details`).locator("summary").click();
    }
    // the kept draft: the chapter times follow the cut, the rest is the model's; the line says so
    const stale = page.getByTestId("pj-pub-llm-stale");
    await expect(stale).toHaveAttribute("data-block", "updated");
    await expect(stale).toContainText("Czasy rozdziałów zaktualizowane");
    await expect(page.getByTestId("pj-pub-title").first()).toHaveValue("Tytuł z modelu jeden");
    const description = page.getByTestId("pj-pub-description");
    const chaptersNow = await page.getByTestId("pj-pub-chapters-text").inputValue();
    const copied = await description.inputValue();
    expect(copied).toContain("Opis napisany przez stand-in.");
    expect(copied).toContain(chaptersNow);
    expect(copied).not.toBe(descriptionBeforeEdit);
    const oldBlock = descriptionBeforeEdit.slice(descriptionBeforeEdit.indexOf("Chapters:"));
    expect(copied).not.toContain(oldBlock.split("\n\n")[0] ?? "");
    // what Copy puts on the clipboard is that text
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByTestId("pj-pub-description-copy").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(copied);
    await page.getByTestId("pj-pub-llm-stale").scrollIntoViewIfNeeded();
    await shoot("okladka-po-montazu-czasy-rozdzialow-zaktualizowane");
    await page.getByTestId("pj-pub-llm-details").locator("summary").click();
    await shoot("okladka-po-montazu-szczegoly-otwarte");
    await page.getByTestId("pj-pub-llm-details").locator("summary").click();
    await shootHooks("okladka-po-montazu-pomysly-na-napis");
    expect(modelRequests).toHaveLength(3);
  });

  await test.step("a description whose chapter block was changed by hand cannot be copied; a new draft is on offer, and nothing asks the model", async () => {
    const file = path.join(dataDir, "post", SID, "model-results.json");
    const stored = await readFile(file, "utf8");
    const results = JSON.parse(stored) as { draft: { value: { draft: { description: string } } } };
    results.draft.value.draft.description = results.draft.value.draft.description.replace(/^00:00 .*$/mu, "00:00 Wpisane ręcznie");
    await writeFile(file, JSON.stringify(results));
    await page.reload();
    await openStep(page, "cover");
    await expect(page.getByTestId("pj-pub-moment").first()).toBeVisible({ timeout: 90_000 });
    const blocked = page.getByTestId("pj-pub-draft-blocked");
    await expect(blocked).toBeVisible();
    await expect(blocked).toContainText("Kopiowanie opisu jest zablokowane");
    await expect(blocked).toContainText("nie da się bezpiecznie wstawić czasów");
    await expect(page.getByTestId("pj-pub-description-copy")).toBeDisabled();
    await expect(page.getByTestId("pj-pub-description")).toHaveCount(0);
    await expect(page.getByTestId("pj-pub-llm-stale")).toHaveAttribute("data-block", "blocked");
    await expect(page.getByTestId("pj-pub-llm-stale")).toContainText("Kopiowanie opisu jest zablokowane");
    // the titles and the tags are still the model's
    await expect(page.getByTestId("pj-pub-title").first()).toHaveValue("Tytuł z modelu jeden");
    await blocked.scrollIntoViewIfNeeded();
    await shoot("okladka-kopiowanie-zablokowane");
    expect(modelRequests).toHaveLength(3);
    // the free way out: the rules' draft, with the current times
    await page.getByTestId("pj-pub-draft-blocked-rules").click();
    const rulesText = await page.getByTestId("pj-pub-chapters-text").inputValue();
    await expect.poll(async () => page.getByTestId("pj-pub-description").inputValue()).toContain(rulesText);
    await expect(page.getByTestId("pj-pub-description-copy")).toBeEnabled();
    expect(modelRequests).toHaveLength(3);
    // the file is put back as the model wrote it
    await writeFile(file, stored);
    await page.reload();
    await openStep(page, "cover");
    await expect(page.getByTestId("pj-pub-moment").first()).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId("pj-pub-draft-blocked")).toHaveCount(0);
    expect(modelRequests).toHaveLength(3);
  });

  await test.step("a second click replaces and is one request; throwing a result away is its own action", async () => {
    await page.getByTestId("pj-pub-chapters-llm").click();
    await expect(page.getByTestId("pj-pub-chapters-llm-stale")).toHaveCount(0);
    expect(modelRequests).toHaveLength(4);
    await page.getByTestId("pj-pub-hooks-llm-discard").click();
    await page.getByTestId("pj-pub-hooks-llm-discard-yes").click();
    await expect(page.getByTestId("pj-pub-hooks-llm-made")).toHaveCount(0);
    await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "rules");
    expect(modelRequests).toHaveLength(4);
  });

  await test.step("the scene plan control: estimate before the click, one request for it, kept after a reload", async () => {
    await openStep(page, "episode");
    await openFold(page, "pj-lay-section");
    await expect(page.getByTestId("pj-lay-suggest-llm-cost")).toContainText("tokenów");
    await shoot("plan-scen-szacunek");
    expect(modelRequests).toHaveLength(4);
    await page.getByTestId("pj-lay-suggest-llm").click();
    await expect(page.getByTestId("pj-lay-suggest-llm-made")).toHaveAttribute("data-showing", "model");
    expect(modelRequests).toHaveLength(5);
    await page.reload();
    await openStep(page, "episode");
    await openFold(page, "pj-lay-section");
    await expect(page.getByTestId("pj-lay-suggest-llm-made")).toHaveAttribute("data-showing", "model");
    await page.getByTestId("pj-lay-suggest-llm-made").scrollIntoViewIfNeeded();
    await shoot("plan-scen-po-odswiezeniu-wynik-modelu");
    expect(modelRequests).toHaveLength(5);
  });

  await context.close();
});

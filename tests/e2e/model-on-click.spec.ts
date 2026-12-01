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
import { openStep } from "../support/project-page.js";
import { script } from "../support/talk.js";

// The language model is never called without a click on a control that names it. The collector here is a second one, started by the
// spec with a language model configured: the model is a stand-in server of this file that counts every request it gets. The step
// "Okładka i tekst" is opened, its frames are made, two frames are picked, the page is reloaded: the stand-in saw nothing. Then the
// control for headline ideas is pressed: it saw one request.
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
      modelRequests.push(`${request.method} ${request.url} ${(body.messages[0]?.content ?? "").slice(0, 40)}`);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ hooks: ["Stand-in hook one", "Stand-in hook two", "Stand-in hook three"] }) } }] }));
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
  const hooksResponse = () => page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/project/thumbnail/hooks"));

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
      const answered = hooksResponse();
      await frames.nth(index).click();
      const response = await answered;
      expect(response.request().postDataJSON()).toMatchObject({ llm: false });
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

  await test.step("press the control for headline ideas: one request, the model's ideas", async () => {
    const answered = hooksResponse();
    await page.getByTestId("pj-pub-hooks-llm").click();
    expect((await answered).request().postDataJSON()).toMatchObject({ llm: true });
    await expect(page.getByTestId("pj-pub-hooks-note")).toHaveAttribute("data-source", "model");
    await expect(page.getByTestId("pj-pub-hook-chip").first()).toHaveText("Stand-in hook one");
    await shoot("okladka-po-kliknieciu-modelu");
    expect(modelRequests).toHaveLength(1);
  });

  await context.close();
});

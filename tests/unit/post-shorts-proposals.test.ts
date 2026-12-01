// The proposals a project keeps (shorts-proposals.json): made by the rules when the transcript is written, with no model; shown
// again after a reload; discards that persist; recomputed when the transcript or the episode edit changed; and the language
// model reached only by an explicit run (`llm: true`), once per click. The "model" is a local HTTP mock that counts its requests.

import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AsrEngine, AsrSession, AsrWord } from "../../src/server/post/asr.js";
import { issueToken } from "../../src/server/tokens.js";
import type { ShortsProposalsFile, ProposalsView } from "../../src/shared/shorts-proposals.js";
import { AUTO_PROPOSALS_MAX, estimateRun, pickAutomatic } from "../../src/shared/shorts-proposals.js";
import type { ShortsRun } from "../../src/shared/shorts-run.js";
import { splitSentences, type ClipSuggestion } from "../../src/shared/clips.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { script, SPEAKERS, type Line } from "../support/talk.js";

const SID = "shorts-proposals-0001";
const DURATION = 150;
const KEY = "sk-ant-proposals-test-key-not-real";
const TOPICS = [
  "The garden needs water every morning because the tomatoes and the roses dry out quickly in summer",
  "Our new database migration moves every customer table to the replicated cluster before the weekend",
  "Training for the marathon means long runs on Sunday and recovery swims during the week",
];

function talk(): Line[] {
  const lines: Line[] = [];
  for (let i = 0; i < 24; i++) {
    const words = (TOPICS[Math.floor(i / 8)] as string).split(" ");
    lines.push({ pid: i % 2 === 0 ? SPEAKERS.A : SPEAKERS.B, text: `${words.slice(0, 8 + (i % 4)).join(" ")}${i % 5 === 4 ? "?" : "."}`, gap: 700, pace: 330 });
  }
  return lines;
}

const { words } = script(talk());
const sentences = splitSentences(words);
const transcriptFile = (text = ""): string => JSON.stringify({ schemaVersion: 1, lang: "en", engine: "test", model: "test", createdAtMs: 0, speakers: [{ pid: SPEAKERS.A, name: "Anna" }, { pid: SPEAKERS.B, name: "Bartek" }], words: text === "" ? words : words.map((word, index) => (index === 0 ? { ...word, t: text } : word)), bleedDropped: 0, stats: { engineWallSec: 0, speechSec: 0, audioSec: 0 } });

interface Mock {
  url: string;
  calls: unknown[];
  delayMs: { value: number };
  close: () => Promise<void>;
}

/** A stand-in for the Anthropic Messages API: every request is counted, the answer is one valid short. */
async function mockModel(): Promise<Mock> {
  const calls: unknown[] = [];
  const delayMs = { value: 0 };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      calls.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.setHeader("content-type", "application/json");
      const from = sentences[9] as { s: number; e: number };
      const to = sentences[16] as { s: number; e: number };
      const answer = { shorts: [{ title: "A migration in one weekend", hook: "Every customer table moves.", reason: "A small story with a deadline.", score: 9, segments: [{ startMs: from.s, endMs: to.e }] }] };
      setTimeout(() => response.end(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: JSON.stringify(answer) }], stop_reason: "end_turn" })), delayMs.value);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, delayMs, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

describe("rule proposals: what the page is shown without a click", () => {
  const clip = (id: string, score: number): ClipSuggestion => ({ id, s: 0, e: 30_000, score, reasons: ["pace"], title: id, speakers: [] });
  it("keeps the best three, drops a weak third, skips what was discarded", () => {
    const strong = [clip("a", 1), clip("b", 0.9), clip("c", 0.8), clip("d", 0.7)];
    expect(pickAutomatic(strong).map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(pickAutomatic([clip("a", 1), clip("b", 0.9), clip("c", 0.59)]).map((c) => c.id)).toEqual(["a", "b"]);
    expect(pickAutomatic(strong, ["a"]).map((c) => c.id)).toEqual(["b", "c", "d"]);
    expect(pickAutomatic([clip("a", 1), clip("b", 0.2)]).map((c) => c.id)).toEqual(["a", "b"]);
    expect(pickAutomatic(strong).length).toBeLessThanOrEqual(AUTO_PROPOSALS_MAX);
    expect(pickAutomatic([])).toEqual([]);
  });
});

describe("the price estimate of one model run", () => {
  it("is the prompt's tokens at the input price plus the answer's at the output price, and unknown without a price", () => {
    const price = { inUsdPerMTok: 5, outUsdPerMTok: 25 };
    const estimate = estimateRun({ promptChars: 30_000, maxOutputTokens: 16_096, price });
    expect(estimate.inputTokens).toBe(10_000);
    expect(estimate.usdTypical).toBeCloseTo((10_000 * 5 + 2500 * 25) / 1e6, 10);
    expect(estimate.usdMax).toBeCloseTo((10_000 * 5 + 16_096 * 25) / 1e6, 10);
    expect(estimateRun({ promptChars: 30_000, maxOutputTokens: 1000, price }).typicalOutputTokens).toBe(1000);
    expect(estimateRun({ promptChars: 30_000, maxOutputTokens: 16_096, price: null })).toMatchObject({ usdTypical: null, usdMax: null, inputTokens: 10_000 });
  });
});

describe.runIf(hasFfmpeg())("proposals of a project, and the model only on an explicit run", () => {
  let mock: Mock;
  let server: TestServer;
  let bare: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const proposals = async (target: TestServer): Promise<ProposalsView> => (await api(target, "GET", url("/clips/proposals"), { token })).body as unknown as ProposalsView;
  const stored = async (target: TestServer): Promise<ShortsProposalsFile> => JSON.parse(await readFile(path.join(target.dir, "post", SID, "shorts-proposals.json"), "utf8")) as ShortsProposalsFile;
  const start = async (target: TestServer, json: unknown): Promise<ShortsRun> => {
    const response = await api(target, "POST", url("/clips/suggest"), { token, json });
    expect(response.status).toBe(202);
    return (response.body as unknown as { run: ShortsRun }).run;
  };

  async function prepare(target: TestServer): Promise<void> {
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: target.dir,
      durationSec: DURATION,
      eventsMs: [],
      cameraSize: "640x360",
      cameraFps: 30,
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true },
        { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true },
      ],
    });
    await api(target, "POST", url(""), { token });
    await api(target, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await target.app.post.idle();
  }
  const writeTranscript = (target: TestServer, text = ""): Promise<void> => writeFile(path.join(target.dir, "post", SID, "transcript.json"), transcriptFile(text));

  beforeAll(async () => {
    mock = await mockModel();
    const common = { POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" };
    server = await startServer({ ...common, LLM_PROVIDER: "anthropic", LLM_URL: mock.url, ANTHROPIC_API_KEY: KEY, LLM_MODEL: "claude-opus-5-5", SHORTS_TIMEOUT_MS: "5000" });
    bare = await startServer(common);
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await Promise.all([prepare(server), prepare(bare)]);
    await Promise.all([writeTranscript(server), writeTranscript(bare)]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all([server.close(), bare.close()]);
    await mock.close();
  });

  it("makes the proposals when the transcript is missing: nothing to propose from, no file", async () => {
    const fresh = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" });
    try {
      await prepare(fresh);
      expect(await proposals(fresh)).toMatchObject({ status: "no_transcript", rules: { proposals: [] }, modelList: null });
    } finally {
      await fresh.close();
    }
  }, 120_000);

  it("opens with 2 or 3 rule proposals and no click, stores them, shows them again after a reload, and never calls the model", async () => {
    const first = await proposals(server);
    expect(first.status).toBe("ready");
    expect(first.modelList).toBeNull();
    expect(first.rules.proposals.length).toBeGreaterThanOrEqual(2);
    expect(first.rules.proposals.length).toBeLessThanOrEqual(AUTO_PROPOSALS_MAX);
    for (const clip of first.rules.proposals) {
      expect(clip.e - clip.s).toBeGreaterThanOrEqual(20_000);
      expect(clip.source).toBeUndefined();
    }
    const file = await stored(server);
    expect(file).toMatchObject({ schemaVersion: 2, model: null, rules: { runId: null, discarded: [] } });
    expect(file.rules?.proposals.map((clip) => clip.id)).toEqual(first.rules.proposals.map((clip) => clip.id));
    // a reload: the same list, not a new one
    const again = await proposals(server);
    expect(again.rules.proposals).toEqual(first.rules.proposals);
    expect(again.rules.createdAtMs).toBe(first.rules.createdAtMs);
    expect(mock.calls).toHaveLength(0);
  });

  it("offers the model with an estimate of this run's cost, from the transcript length and the model's price", async () => {
    const view = await proposals(server);
    expect(view.model).toMatchObject({ available: true, local: false, model: "claude-opus-5-5" });
    const estimate = view.model.estimate;
    expect(estimate).not.toBeNull();
    expect(estimate?.inputTokens).toBeGreaterThan(500);
    // Opus 5.5 is on the price table: 5 USD in, 25 USD out per million tokens
    expect(estimate?.usdTypical).toBeCloseTo(((estimate?.inputTokens ?? 0) * 5 + (estimate?.typicalOutputTokens ?? 0) * 25) / 1e6, 10);
    expect(estimate?.usdMax).toBeGreaterThan(estimate?.usdTypical ?? 0);
    // no model: no offer, and no estimate
    expect((await proposals(bare)).model).toEqual({ available: false, local: false, model: null, estimate: null, replaces: null });
    expect(mock.calls).toHaveLength(0);
  });

  it("uses the price the host configured, and gives no amount for a model without a known price", async () => {
    const priced = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", LLM_URL: mock.url, LLM_MODEL: "my-model", LLM_PRICE_INPUT_USD_PER_MTOK: "2", LLM_PRICE_OUTPUT_USD_PER_MTOK: "8" });
    const unpriced = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", LLM_URL: mock.url, LLM_MODEL: "my-model" });
    try {
      await Promise.all([prepare(priced), prepare(unpriced)]);
      await Promise.all([writeTranscript(priced), writeTranscript(unpriced)]);
      const a = (await proposals(priced)).model.estimate;
      expect(a?.usdTypical).toBeCloseTo(((a?.inputTokens ?? 0) * 2 + (a?.typicalOutputTokens ?? 0) * 8) / 1e6, 10);
      // the mock listens on the loopback address: a model on this machine, with no price set
      const none = (await proposals(unpriced)).model;
      expect(none).toMatchObject({ local: true });
      expect(none.estimate).toMatchObject({ usdTypical: null, usdMax: null });
    } finally {
      await Promise.all([priced.close(), unpriced.close()]);
    }
  }, 300_000);

  it("a discard persists across a reload, and propose again skips it, without the model", async () => {
    const before = await proposals(server);
    const gone = before.rules.proposals[0]?.id as string;
    const after = (await api(server, "POST", url("/clips/proposals/discard"), { token, json: { id: gone, list: "rule" } })).body as unknown as ProposalsView;
    expect(after.rules.proposals.map((clip) => clip.id)).not.toContain(gone);
    expect((await proposals(server)).rules.proposals.map((clip) => clip.id)).not.toContain(gone);
    expect((await stored(server)).rules?.discarded).toEqual([gone]);
    expect((await api(server, "POST", url("/clips/proposals/discard"), { token, json: { id: "no-such-clip" } })).status).toBe(404);
    // "propose again": a run by the rules, with the model off
    const run = await start(server, { llm: false });
    expect(run.params.llm).toBe(false);
    await server.app.post.idle();
    const next = await proposals(server);
    expect(next.rules.proposals.map((clip) => clip.id)).not.toContain(gone);
    expect(next.rules.proposals.length).toBeGreaterThan(0);
    expect(mock.calls).toHaveLength(0);
  });

  it("recomputes when the transcript changed, and never shows the old list as current", async () => {
    const before = await proposals(server);
    const oldFile = await stored(server);
    const oldKey = oldFile.rules?.key as { transcript: string };
    await writeTranscript(server, "Changed.");
    const after = await proposals(server);
    expect((await stored(server)).rules?.key.transcript).not.toBe(oldKey.transcript);
    // what the host discarded stays discarded: the ids are the words' own
    expect((await stored(server)).rules?.discarded).toEqual(oldFile.rules?.discarded);
    expect(after.rules.createdAtMs).toBeGreaterThanOrEqual(before.rules.createdAtMs);
    await writeTranscript(server);
    expect(mock.calls).toHaveLength(0);
  });

  it("recomputes when the episode edit changed, leaving out what the edit removed", async () => {
    const before = await proposals(server);
    const target = before.rules.proposals[0] as ClipSuggestion;
    const rev = ((await api(server, "GET", url("/edl"), { token })).body as { rev: number }).rev;
    const saved = await api(server, "PUT", url("/edl"), { token, json: { baseRev: rev, removed: [{ s: target.s, e: target.e }] } });
    expect(saved.status).toBe(200);
    const after = await proposals(server);
    expect((await stored(server)).rules?.key.edlRev).toBe(rev + 1);
    for (const clip of after.rules.proposals) expect(clip.e <= target.s || clip.s >= target.e, `${clip.s}-${clip.e} lies in the removed ${target.s}-${target.e}`).toBe(true);
    await api(server, "PUT", url("/edl"), { token, json: { baseRev: rev + 1, removed: [] } });
    expect(mock.calls).toHaveLength(0);
  });

  it("calls the model exactly once per priced click, never on open, reload, propose again or the transcript hook", async () => {
    await writeTranscript(server);
    mock.calls.length = 0;
    await proposals(server);
    await proposals(server);
    await start(server, {});
    await server.app.post.idle();
    await start(server, { llm: false });
    await server.app.post.idle();
    expect(mock.calls).toHaveLength(0);

    const run = await start(server, { llm: true });
    expect(run.status).toBe("running");
    await server.app.post.idle();
    expect(mock.calls).toHaveLength(1);
    const view = await proposals(server);
    expect(view.modelList?.proposals[0]?.title).toBe("A migration in one weekend");
    expect((await stored(server)).model?.runId).toBe(run.id);
    expect(view.rules.proposals.length).toBeGreaterThan(0);
    // reading it again, or opening the page again, costs nothing
    await proposals(server);
    expect(mock.calls).toHaveLength(1);
    // a second click is a second request, and only a click
    await start(server, { llm: true });
    await server.app.post.idle();
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls).toHaveLength(2);
  });

  it("keeps the model's list beside the rules' across a reload, an edit of the episode and propose again, says what the edit did to it, and replaces it only on the next priced click", async () => {
    await writeTranscript(server);
    const edl = async () => ((await api(server, "GET", url("/edl"), { token })).body as { rev: number }).rev;
    const setCuts = async (removed: { s: number; e: number }[]) => expect((await api(server, "PUT", url("/edl"), { token, json: { baseRev: await edl(), removed } })).status).toBe(200);
    await setCuts([]);
    mock.calls.length = 0;
    await start(server, { llm: true });
    await server.app.post.idle();
    expect(mock.calls).toHaveLength(1);
    const made = (await proposals(server)).modelList;
    if (!made) throw new Error("the model's list was not stored");
    const only = made.proposals[0] as ClipSuggestion;
    expect(made.proposals).toHaveLength(1);
    expect(made.staleness).toEqual({ edited: false, transcriptChanged: false, outdated: [] });

    // a reload and "propose again" (rules, no model): the list is still there, as it was made, beside the rules' own
    expect((await proposals(server)).modelList).toEqual(made);
    await start(server, { llm: false });
    await server.app.post.idle();
    const again = await proposals(server);
    expect(again.modelList).toEqual(made);
    expect(again.rules.proposals.length).toBeGreaterThan(0);
    expect(mock.calls).toHaveLength(1);

    // an edit that removes a stretch inside the model's excerpt: the list stays, says it was made before the edit, and marks that proposal
    const part = (only.segments ?? [{ s: only.s, e: only.e }])[0] as { s: number; e: number };
    await setCuts([{ s: part.s + 2000, e: part.s + 4000 }]);
    const edited = await proposals(server);
    expect(edited.modelList?.proposals.map((clip) => clip.id)).toEqual([only.id]);
    expect(edited.modelList?.staleness).toEqual({ edited: true, transcriptChanged: false, outdated: [{ id: only.id, reason: "cut" }] });
    expect((await stored(server)).model?.key.edlRev).toBeLessThan((await stored(server)).rules?.key.edlRev ?? 0);
    await start(server, { llm: false });
    await server.app.post.idle();
    expect((await proposals(server)).modelList?.proposals.map((clip) => clip.id)).toEqual([only.id]);

    // an edit elsewhere: the list says it was made before the edit, and nothing is marked
    await setCuts([{ s: 0, e: 1000 }]);
    expect((await proposals(server)).modelList?.staleness).toEqual({ edited: true, transcriptChanged: false, outdated: [] });

    // a new transcript: the words may differ, so every proposal is marked and none is dropped
    await writeTranscript(server, "Changed.");
    const rewritten = (await proposals(server)).modelList;
    expect(rewritten?.staleness).toMatchObject({ transcriptChanged: true, outdated: [{ id: only.id, reason: "transcript" }] });
    await writeTranscript(server);

    // a discard of a model proposal persists, across a reload and "propose again", like a rules proposal's
    const before = await proposals(server);
    expect(before.model.replaces).toEqual({ createdAtMs: made.createdAtMs, count: 1 });
    const discarded = (await api(server, "POST", url("/clips/proposals/discard"), { token, json: { id: only.id, list: "model" } })).body as unknown as ProposalsView;
    expect(discarded.modelList?.proposals).toEqual([]);
    await start(server, { llm: false });
    await server.app.post.idle();
    const gone = await proposals(server);
    expect(gone.modelList?.proposals).toEqual([]);
    expect((await stored(server)).model?.discarded).toEqual([only.id]);
    expect((await api(server, "POST", url("/clips/proposals/discard"), { token, json: { id: only.id, list: "other" } })).status).toBe(400);
    expect(mock.calls).toHaveLength(1);

    // the next priced click is the only thing that replaces the list: a new one, with no discards and current
    await start(server, { llm: true });
    await server.app.post.idle();
    expect(mock.calls).toHaveLength(2);
    const replaced = (await proposals(server)).modelList;
    expect(replaced?.createdAtMs).toBeGreaterThan(made.createdAtMs);
    expect(replaced?.proposals.map((clip) => clip.id)).toEqual([only.id]);
    expect(replaced?.staleness).toEqual({ edited: false, transcriptChanged: false, outdated: [] });
    await setCuts([]);
  });

  it("reads a list that an earlier version stored (one list, made by the model) as the model's list", async () => {
    const file = path.join(server.dir, "post", SID, "shorts-proposals.json");
    const current = await stored(server);
    const old = current.model as NonNullable<ShortsProposalsFile["model"]>;
    await writeFile(file, JSON.stringify({ schemaVersion: 1, source: "agent", ...old }));
    const view = await proposals(server);
    expect(view.modelList?.proposals.map((clip) => clip.id)).toEqual(old.proposals.map((clip) => clip.id));
    expect(view.rules.proposals.length).toBeGreaterThan(0);
    expect((await stored(server)).schemaVersion).toBe(2);
  });

  it("on a project with no run file, two requests that arrive together start one run and at most one model request", async () => {
    await rm(path.join(server.dir, "post", SID, "shorts-suggest.json"), { force: true });
    mock.calls.length = 0;
    mock.delayMs.value = 400;
    try {
      const [first, second, third] = await Promise.all([start(server, { llm: true }), start(server, { llm: true }), start(server, { llm: true })]);
      expect([second.id, third.id]).toEqual([first.id, first.id]);
      await server.app.post.idle();
      expect(mock.calls).toHaveLength(1);
    } finally {
      mock.delayMs.value = 0;
    }
  });

  it("asks nothing where no model is configured, even for llm: true", async () => {
    const run = await start(bare, { llm: true });
    await bare.app.post.idle();
    const done = ((await api(bare, "GET", url("/clips/suggest"), { token })).body as unknown as { run: ShortsRun }).run;
    expect(done).toMatchObject({ id: run.id, status: "done", result: { llmAsked: false, llmAvailable: false, source: "rule" } });
    expect(mock.calls.length).toBeLessThanOrEqual(2);
  });
});

/** Stand-in engine for the transcript job: three sentences per speech window. */
class SentenceEngine implements AsrEngine {
  readonly id = "fake";
  readonly model = "fake-1";
  async open(): Promise<AsrSession> {
    return {
      transcribe: async (files) =>
        files.map((): AsrWord[] => {
          const out: AsrWord[] = [];
          for (let sentence = 0; sentence < 4; sentence++) for (let w = 0; w < 4; w++) out.push({ w: w === 3 ? "done." : "word", s: 0.2 + sentence * 2 + w * 0.4, e: 0.5 + sentence * 2 + w * 0.4 });
          return out;
        }),
      detectLanguage: async () => "en",
      close: async () => undefined,
    };
  }
}

describe.runIf(hasFfmpeg())("the transcript job proposes shorts when it succeeds", () => {
  let mock: Mock;
  let server: TestServer;
  let token: string;
  const sid = "shorts-proposals-hook-0001";

  beforeAll(async () => {
    mock = await mockModel();
    const work = mkdtempSync(path.join(tmpdir(), "syncrecord-proposals-"));
    // speech windows of 9 s every 12 s, so that the transcript has sentences spread over a couple of minutes
    const windows: [number, number][] = [];
    for (let at = 2; at < 140; at += 12) windows.push([at, at + 9]);
    const enable = windows.map(([from, to]) => `between(t,${from},${to})`).join("+");
    for (const name of ["a.wav", "b.wav"]) execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:r=16000:d=150", "-af", `volume=${name === "a.wav" ? 0 : -60}dB:enable='1-(${enable})',volume=-20dB:enable='${enable}'`, path.join(work, name)]);
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", LLM_PROVIDER: "anthropic", LLM_URL: mock.url, ANTHROPIC_API_KEY: KEY }, new SentenceEngine());
    await makeSyntheticSession({
      sessionId: sid,
      storageDir: server.dir,
      durationSec: 150,
      eventsMs: [],
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: path.join(work, "a.wav") },
        { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: path.join(work, "b.wav") },
      ],
    });
    token = issueToken(SECRET, { sid, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", `/api/sessions/${sid}/project`, { token });
    await api(server, "POST", `/api/sessions/${sid}/project/jobs`, { token, json: { kind: "conform" } });
    await server.app.post.idle();
  }, 180_000);

  afterAll(async () => {
    await server.close();
    await mock.close();
  });

  it("writes shorts-proposals.json by the rules as the job ends, with a spy model that sees 0 calls", async () => {
    const queued = await api(server, "POST", `/api/sessions/${sid}/project/jobs`, { token, json: { kind: "transcribe", params: { lang: "en" } } });
    expect(queued.status).toBe(202);
    await server.app.post.idle();
    const file = JSON.parse(await readFile(path.join(server.dir, "post", sid, "shorts-proposals.json"), "utf8")) as ShortsProposalsFile;
    expect(file.model).toBeNull();
    expect(file.rules?.runId).toBeNull();
    expect(file.rules?.proposals.length).toBeGreaterThanOrEqual(1);
    expect(file.rules?.proposals.length).toBeLessThanOrEqual(AUTO_PROPOSALS_MAX);
    expect(mock.calls).toHaveLength(0);
  }, 120_000);
});

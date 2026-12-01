// The language model is reached only by a request that says `llm: true`: a counting stand-in for the model server sees nothing on
// opening a project, on reads, on the frame job, on picking frames or on a reload, nothing on a request without `llm: true`, and
// exactly one request per explicit click for each of the four uses (chapter titles, headline ideas, the description draft, the
// scene plan). No real model, no network beyond loopback.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatChapters } from "../../src/shared/chapters.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { script, SPEAKERS, type Line } from "../support/talk.js";

const SID = "model-click-fixture-0001";
const DURATION = 150;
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

interface StandIn {
  url: string;
  /** Every request the model server received. */
  calls: { system: string; user: string }[];
  /** While set, the model server answers every request with an error: the answer is not usable. */
  failing: boolean;
  close: () => Promise<void>;
}

/** An OpenAI-compatible model server that counts what it is asked and answers each use with something valid. */
async function standIn(): Promise<StandIn> {
  const calls: StandIn["calls"] = [];
  const state = { failing: false };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: { content: string }[] };
      const system = body.messages[0]?.content ?? "";
      const user = body.messages[1]?.content ?? "";
      calls.push({ system, user });
      if (state.failing) {
        response.statusCode = 500;
        response.end("{}");
        return;
      }
      let answer: unknown = { ratings: [] };
      if (system.includes("plan the picture")) answer = { segments: [{ i: 0, layout: "side-by-side" }] };
      else if (system.includes("title the chapters")) answer = { titles: (user.match(/### Chapter \d+/gu) ?? []).map((_, index) => `Stand-in chapter ${index + 1}`) };
      else if (system.includes("YouTube metadata")) answer = { titles: ["Stand-in title one", "Stand-in title two", "Stand-in title three"], summary: "A summary from the stand-in.", tags: ["stand-in"] };
      else if (system.includes("few words printed")) answer = { hooks: ["Stand-in hook one", "Stand-in hook two", "Stand-in hook three"] };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(answer) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    get failing() {
      return state.failing;
    },
    set failing(value: boolean) {
      state.failing = value;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

describe.runIf(hasFfmpeg())("the language model only on a click that asks for it", () => {
  let model: StandIn;
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const post = (route: string, json: unknown) => api(server, "POST", url(route), { token, json });
  const asked = (): number => model.calls.length;

  beforeAll(async () => {
    model = await standIn();
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", LLM_URL: model.url, LLM_TIMEOUT_MS: "5000" });
    await makeSyntheticSession({ sessionId: SID, storageDir: server.dir, durationSec: DURATION, eventsMs: [5000, 60_000, 120_000], cameraSize: "640x360", cameraFps: 30, participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }, { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }] });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
    const { words } = script(talk());
    await writeFile(path.join(server.dir, "post", SID, "transcript.json"), JSON.stringify({ schemaVersion: 1, lang: "en", engine: "test", model: "test", createdAtMs: 0, speakers: [{ pid: SPEAKERS.A, name: "Anna" }, { pid: SPEAKERS.B, name: "Bartek" }], words, bleedDropped: 0, stats: { engineWallSec: 0, speechSec: 0, audioSec: 0 } }));
  }, 300_000);

  afterAll(async () => {
    await server.close();
    await model.close();
  });

  it("knows the model is configured and still makes no request on opening, reads, the frame job, picking frames or a reload", async () => {
    const opened = await api(server, "GET", url(""), { token });
    expect((opened.body as { settings: { llm: boolean } }).settings.llm).toBe(true);
    const chapters = (await api(server, "GET", url("/chapters"), { token })).body as { llmUsed: boolean; chapters: unknown[] };
    expect(chapters.llmUsed).toBe(false);
    expect(chapters.chapters.length).toBeGreaterThan(0);
    // the frame job
    const started = await post("/thumbnail/previews", { kind: "video" });
    expect(started.status).toBe(202);
    await server.app.post.idle();
    // picking a frame, then another one: the page asks for the rules' ideas, `llm: false`
    for (const atMs of [4000, 30_000]) {
      const hooks = (await post("/thumbnail/hooks", { atMs, llm: false })).body as { hooks: string[]; llmUsed: boolean };
      expect(hooks.llmUsed).toBe(false);
      expect(hooks.hooks.length).toBeGreaterThan(0);
    }
    // a reload: the project and the chapters again
    await api(server, "GET", url(""), { token });
    await api(server, "GET", url("/chapters"), { token });
    await api(server, "GET", url("/chapters?llm=1"), { token });
    expect(asked()).toBe(0);
  });

  it("makes no request for any use unless the body has llm: true", async () => {
    const bodies: unknown[] = [{}, { llm: false }, { llm: "true" }, { llm: 1 }, { llm: null }, { llm: [true] }];
    for (const json of bodies) {
      expect(((await post("/chapters", json)).body as { llmUsed: boolean }).llmUsed).toBe(false);
      expect(((await post("/publish/draft", { language: "en", ...(json as object) })).body as { llmUsed: boolean }).llmUsed).toBe(false);
      expect(((await post("/thumbnail/hooks", { atMs: 4000, ...(json as object) })).body as { llmUsed: boolean }).llmUsed).toBe(false);
      expect(((await post("/scenes/suggest", json)).body as { source: string }).source).toBe("rules");
    }
    expect(asked()).toBe(0);
    // nobody who never touched the model has a file for it
    expect(existsSync(path.join(server.dir, "post", SID, "model-results.json"))).toBe(false);
  });

  it("makes exactly one request per click for each of the four uses", async () => {
    const before = asked();
    const chapters = (await post("/chapters", { llm: true })).body as { llmUsed: boolean; chapters: { title: string }[] };
    expect(asked() - before).toBe(1);
    expect(chapters.llmUsed).toBe(true);
    expect(chapters.chapters[0]?.title).toBe("Stand-in chapter 1");

    const hooks = (await post("/thumbnail/hooks", { atMs: 4000, llm: true })).body as { llmUsed: boolean; hooks: string[] };
    expect(asked() - before).toBe(2);
    expect(hooks.llmUsed).toBe(true);
    expect(hooks.hooks).toContain("Stand-in hook one");

    const draft = (await post("/publish/draft", { language: "en", llm: true })).body as { llmUsed: boolean; draft: { titles: string[] } };
    expect(asked() - before).toBe(3);
    expect(draft.llmUsed).toBe(true);
    expect(draft.draft.titles[0]).toBe("Stand-in title one");

    const scenes = (await post("/scenes/suggest", { llm: true })).body as { source: string };
    expect(asked() - before).toBe(4);
    expect(scenes.source).toBe("llm");
  });

  // ---- what the model made is kept ------------------------------------------------------------------------------------------

  interface Place {
    offer: { available: boolean; local: boolean; estimate: { inputTokens: number; usdTypical: number | null } | null; replaces: { createdAtMs: number; count: number } | null };
    kept: { createdAtMs: number; use: "model" | "rules"; staleness: { edited: boolean; transcriptChanged: boolean; total: number; fits: number; added: number; basisChanged: boolean }; chapterBlock?: { status: string; reason: string | null } } | null;
  }
  /** The fields of the reads of the places and of the edit that these tests look at. */
  interface Read {
    rev: number;
    chapters: { title: string; startMs: number }[];
    validation: { ok: boolean };
    draft: { titles: string[]; description: string } | null;
    chapterBlock: { status: "current" | "updated" | "blocked"; reason: string | null };
    hooks: string[];
    keptShown: boolean;
    result: { source: string; fresh: boolean } | null;
    model: Place;
  }
  const read = async (route: string): Promise<Read> => (await api(server, "GET", url(route), { token })).body as unknown as Read;
  const AT = 4000;
  /** Every place as a read shows it: the titles, the draft, the ideas of the frame, the scene plan. */
  async function everything() {
    const chapters = await read("/chapters");
    const draft = await read("/publish/draft");
    const hooks = await read(`/thumbnail/hooks?atMs=${AT}`);
    const scenes = await read("/scenes/suggest");
    return { chapters, draft, hooks, scenes, places: { chapters: chapters.model as Place, draft: draft.model as Place, hooks: hooks.model as Place, scenes: scenes.model as Place } };
  }
  const resultsFile = async (): Promise<{ hooks: Record<string, unknown>; chapters: unknown; draft: unknown; scenes: unknown }> => JSON.parse(await readFile(path.join(server.dir, "post", SID, "model-results.json"), "utf8"));

  it("shows what the model made again after a reload, on a read, with no request", async () => {
    const before = asked();
    // a reload: the project, then every read of every place; the GET of every other route as well
    await api(server, "GET", url(""), { token });
    for (const route of ["/chapters", "/chapters?llm=1", "/publish/draft?llm=true", `/thumbnail/hooks?atMs=${AT}&llm=true`, "/scenes/suggest?llm=true", "/scenes", "/edl", "/clips", "/clips/proposals", "/clips/suggest", "/jobs", "/exports", "/transcript"]) await api(server, "GET", url(route), { token });
    const now = await everything();
    expect(asked()).toBe(before);
    expect(now.chapters.chapters[0]?.title).toBe("Stand-in chapter 1");
    expect(now.draft.draft?.titles[0]).toBe("Stand-in title one");
    expect(now.hooks.hooks).toContain("Stand-in hook one");
    expect(now.scenes.result?.source).toBe("llm");
    expect(now.scenes.result?.fresh).toBe(false);
    for (const place of Object.values(now.places)) {
      expect(place.kept?.use).toBe("model");
      expect(place.kept?.staleness).toMatchObject({ edited: false, transcriptChanged: false, basisChanged: false });
    }
    expect((await resultsFile()).hooks[String(AT)]).toBeDefined();
  });

  it("estimates every click before it is made, from the prompt as it would be sent, without asking the model", async () => {
    const before = asked();
    const { places } = await everything();
    for (const place of Object.values(places)) {
      expect(place.offer.available).toBe(true);
      // a model on this machine, no price set: tokens only, no sum, no price per call
      expect(place.offer.local).toBe(true);
      expect(place.offer.estimate?.inputTokens).toBeGreaterThan(0);
      expect(place.offer.estimate?.usdTypical).toBeNull();
      expect(place.offer.replaces?.createdAtMs).toBeGreaterThan(0);
    }
    // the estimate follows the prompt: the draft sends an excerpt of the transcript, a frame's ideas only a sentence
    expect(places.draft.offer.estimate?.inputTokens).toBeGreaterThan(places.hooks.offer.estimate?.inputTokens ?? Infinity);
    expect(asked()).toBe(before);
  });

  it("switches each place to the rules and back with no request, and the draft chain follows the selection", async () => {
    const before = asked();
    for (const [place, extra] of [["chapters", {}], ["draft", {}], ["hooks", { atMs: AT }], ["scenes", {}]] as const) {
      expect((await post(`/model-results/${place}/use`, { use: "rules", ...extra })).status).toBe(200);
    }
    const rules = await everything();
    expect(rules.chapters.chapters.some((chapter: { title: string }) => chapter.title.startsWith("Stand-in"))).toBe(false);
    expect(rules.draft.draft?.titles[0]).not.toBe("Stand-in title one");
    expect(rules.hooks.hooks).not.toContain("Stand-in hook one");
    expect(rules.scenes.result?.source).toBe("rules");
    for (const place of Object.values(rules.places)) expect(place.kept?.use).toBe("rules");
    // the rules' draft is written with the rules' chapter titles while the chapters are on the rules
    const rulesDraft = (await post("/publish/draft", { language: "en" })).body as { draft: { description: string } };
    expect(rulesDraft.draft.description).not.toContain("Stand-in chapter");
    for (const [place, extra] of [["chapters", {}], ["draft", {}], ["hooks", { atMs: AT }], ["scenes", {}]] as const) {
      expect((await post(`/model-results/${place}/use`, { use: "model", ...extra })).status).toBe(200);
    }
    const back = await everything();
    expect(back.chapters.chapters[0]?.title).toBe("Stand-in chapter 1");
    expect(back.draft.draft?.titles[0]).toBe("Stand-in title one");
    // the chain: with the model's chapter titles kept, the rules' draft uses them too, and no request for titles is made
    const chained = (await post("/publish/draft", { language: "en" })).body as { draft: { description: string }; llmUsed: boolean };
    expect(chained.llmUsed).toBe(false);
    expect(chained.draft.description).toContain("Stand-in chapter 1");
    expect(asked()).toBe(before);
    // a place with nothing kept has nothing to switch
    expect((await post("/model-results/hooks/use", { use: "rules", atMs: 99_000 })).status).toBe(404);
  });

  it("says what still fits when the episode was edited, and does not ask the model again", async () => {
    const before = asked();
    const edl = await read("/edl");
    const saved = await api(server, "PUT", url("/edl"), { token, json: { baseRev: edl.rev, removed: [{ s: 20_000, e: 50_000 }] } });
    expect(saved.status).toBe(200);
    const now = await everything();
    for (const place of [now.places.chapters, now.places.draft, now.places.scenes]) {
      expect(place.kept?.staleness.edited).toBe(true);
      expect(place.kept?.staleness.transcriptChanged).toBe(false);
    }
    // the chapters after the cut start at other times: those titles do not fit any more, and the list stays one YouTube accepts
    expect((now.places.chapters.kept?.staleness.fits ?? 0)).toBeLessThan(now.places.chapters.kept?.staleness.total ?? 0);
    expect(now.chapters.validation.ok === true || now.chapters.chapters[0]?.startMs === 0).toBe(true);
    // the draft was written with the chapter list of the earlier cut
    expect(now.places.draft.kept?.staleness.basisChanged).toBe(true);
    expect(now.draft.draft?.titles[0]).toBe("Stand-in title one");
    // the prose and the titles are the model's; the chapter block of the description is the one of the cut as it is now, as the chapters step shows it
    expect(now.draft.draft?.description).toContain("A summary from the stand-in.");
    expect(now.draft.chapterBlock).toEqual({ status: "updated", reason: null });
    expect(now.places.draft.kept?.chapterBlock).toEqual({ status: "updated", reason: null });
    expect(now.draft.draft?.description).toContain(formatChapters(now.chapters.chapters));
    // reading and copying a kept draft after the edit is reading: no request, whatever the read asks, and the file keeps what the model wrote
    for (const route of ["/publish/draft", "/publish/draft?llm=true", "/publish/draft?language=en"]) expect(((await read(route)).draft?.description ?? "").includes(formatChapters(now.chapters.chapters))).toBe(true);
    expect(((await resultsFile()).draft as { value: { draft: { description: string } } }).value.draft.description).not.toContain(formatChapters(now.chapters.chapters));
    expect(asked()).toBe(before);
    // somebody changed the block of the stored description by hand: it cannot be rebuilt safely, and the read says so
    const file = path.join(server.dir, "post", SID, "model-results.json");
    const stored = await readFile(file, "utf8");
    const results = JSON.parse(stored) as { draft: { value: { draft: { description: string } } } };
    results.draft.value.draft.description = results.draft.value.draft.description.replace(/^00:00 .*$/mu, "00:00 Written by hand");
    await writeFile(file, JSON.stringify(results));
    const blocked = await everything();
    expect(blocked.draft.chapterBlock).toEqual({ status: "blocked", reason: "changed" });
    expect(blocked.places.draft.kept?.chapterBlock?.status).toBe("blocked");
    expect(blocked.draft.draft?.titles[0]).toBe("Stand-in title one");
    expect(asked()).toBe(before);
    await writeFile(file, stored);
    expect((await read("/publish/draft")).chapterBlock.status).toBe("updated");
    // the way the edit came back: the kept answers are as they were
    const after = await api(server, "PUT", url("/edl"), { token, json: { baseRev: (saved.body as { rev: number }).rev, removed: [] } });
    expect(after.status).toBe(200);
    const back = await everything();
    expect(back.places.chapters.kept?.staleness.fits).toBe(now.places.chapters.kept?.staleness.total);
    expect(back.draft.chapterBlock.status).toBe("current");
    expect(asked()).toBe(before);
  });

  it("makes exactly one request for the second click of each place, and the answer replaces the kept one", async () => {
    const before = asked();
    const firstMade = (await everything()).places.chapters.kept?.createdAtMs ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await post("/chapters", { llm: true });
    expect(asked() - before).toBe(1);
    await post("/thumbnail/hooks", { atMs: AT, llm: true });
    await post("/publish/draft", { language: "en", llm: true });
    await post("/scenes/suggest", { llm: true });
    expect(asked() - before).toBe(4);
    const now = await everything();
    expect(now.places.chapters.kept?.createdAtMs).toBeGreaterThan(firstMade);
    expect(asked() - before).toBe(4);
  });

  it("leaves the kept answers where they are when a click fails, and says that they stay", async () => {
    const kept = await everything();
    const before = asked();
    model.failing = true;
    try {
      const chapters = (await post("/chapters", { llm: true })).body as { llmUsed: boolean; llmAsked: boolean; llmFailure: string | null; chapters: { title: string }[]; model: Place };
      const draft = (await post("/publish/draft", { language: "en", llm: true })).body as { llmUsed: boolean; keptShown: boolean; draft: { titles: string[] } };
      const hooks = (await post("/thumbnail/hooks", { atMs: AT, llm: true })).body as { llmUsed: boolean; keptShown: boolean; hooks: string[] };
      const scenes = (await post("/scenes/suggest", { llm: true })).body as { source: string; fresh: boolean; llmFailure: string | null };
      expect(asked() - before).toBe(4);
      expect(chapters.llmAsked).toBe(true);
      expect(chapters.llmUsed).toBe(false);
      expect(chapters.llmFailure).not.toBeNull();
      expect(chapters.chapters[0]?.title).toBe("Stand-in chapter 1");
      expect(chapters.model.kept?.createdAtMs).toBe(kept.places.chapters.kept?.createdAtMs);
      expect(draft.llmUsed).toBe(false);
      expect(draft.keptShown).toBe(true);
      expect(draft.draft.titles[0]).toBe("Stand-in title one");
      expect(hooks.keptShown).toBe(true);
      expect(hooks.hooks).toContain("Stand-in hook one");
      // nothing of the kept answer is to be put on the plan again by a failed click
      expect(scenes).toMatchObject({ source: "llm", fresh: false });
      expect(scenes.llmFailure).not.toBeNull();
    } finally {
      model.failing = false;
    }
    const after = await everything();
    expect(after.places.chapters.kept?.createdAtMs).toBe(kept.places.chapters.kept?.createdAtMs);
    expect(after.places.draft.kept?.createdAtMs).toBe(kept.places.draft.kept?.createdAtMs);
    expect(after.places.hooks.kept?.createdAtMs).toBe(kept.places.hooks.kept?.createdAtMs);
    expect(after.places.scenes.kept?.createdAtMs).toBe(kept.places.scenes.kept?.createdAtMs);
  });

  it("keeps the ideas of the frames asked for, within a bound, the oldest going first", async () => {
    const before = asked();
    for (let i = 0; i < 14; i++) await post("/thumbnail/hooks", { atMs: 1000 + i * 2000, llm: true });
    expect(asked() - before).toBe(14);
    const frames = Object.keys((await resultsFile()).hooks);
    expect(frames.length).toBe(12);
    // the frame asked for first is gone, the last one is kept, the ideas belong to the frame they were asked for
    expect(frames).not.toContain("1000");
    expect(frames).toContain(String(1000 + 13 * 2000));
    expect((await read(`/thumbnail/hooks?atMs=${1000 + 13 * 2000}`)).keptShown).toBe(true);
    expect((await read(`/thumbnail/hooks?atMs=${1000}`)).keptShown).toBe(false);
    expect(asked() - before).toBe(14);
  });

  it("throws a kept answer away only on the person's explicit action, and the rules' result remains", async () => {
    const before = asked();
    const last = 1000 + 13 * 2000;
    for (const [place, extra] of [["chapters", {}], ["draft", {}], ["hooks", { atMs: last }], ["scenes", {}]] as const) {
      expect((await post(`/model-results/${place}/discard`, extra)).status).toBe(200);
      expect((await post(`/model-results/${place}/discard`, extra)).status).toBe(404);
    }
    const now = await everything();
    for (const place of [now.places.chapters, now.places.draft, now.places.scenes]) expect(place.kept).toBeNull();
    expect((await read(`/thumbnail/hooks?atMs=${last}`)).keptShown).toBe(false);
    expect(now.chapters.chapters.some((chapter: { title: string }) => chapter.title.startsWith("Stand-in"))).toBe(false);
    expect(now.draft.draft).toBeNull();
    expect(now.scenes.result).toBeNull();
    expect(asked()).toBe(before);
  });
});

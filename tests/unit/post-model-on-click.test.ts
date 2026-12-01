// The language model is reached only by a request that says `llm: true`: a counting stand-in for the model server sees nothing on
// opening a project, on reads, on the frame job, on picking frames or on a reload, nothing on a request without `llm: true`, and
// exactly one request per explicit click for each of the four uses (chapter titles, headline ideas, the description draft, the
// scene plan). No real model, no network beyond loopback.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  calls: { system: string }[];
  close: () => Promise<void>;
}

/** An OpenAI-compatible model server that counts what it is asked and answers each use with something valid. */
async function standIn(): Promise<StandIn> {
  const calls: StandIn["calls"] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: { content: string }[] };
      const system = body.messages[0]?.content ?? "";
      const user = body.messages[1]?.content ?? "";
      calls.push({ system });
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

  it("gives the rules' chapter titles again on the next read after a model click", async () => {
    const before = asked();
    const read = (await api(server, "GET", url("/chapters"), { token })).body as { llmUsed: boolean; chapters: { title: string }[] };
    expect(read.llmUsed).toBe(false);
    expect(read.chapters.some((chapter) => chapter.title.startsWith("Stand-in"))).toBe(false);
    expect(asked()).toBe(before);
  });
});

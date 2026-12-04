// The effects of a rendered short (the `effects` parameter of the render job): the length of the file with transitions and an
// end card, picture and sound in step after the joins overlap, captions and the hook card inside the safe area of a vertical
// short, the "pop" caption preset, and the request validation. Synthetic recording: a tone and a flash every 11 s from 3 s,
// and a barcode in the picture that says which source frame each output frame came from.

import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captionBoxes, captionStyleById, hookCardLayout, layoutCaptions, toAss } from "../../src/shared/captions.js";
import { END_CARD_MS, joinOverlapFrames, NO_EFFECTS, parseEffects } from "../../src/shared/effects.js";
import { insideRect, safeArea } from "../../src/shared/safe-area.js";
import { wordsOnSegments } from "../../src/shared/segments.js";
import { issueToken } from "../../src/server/tokens.js";
import { audioProgramGraph } from "../../src/server/post/render.js";
import { programEffectsGraph, programFrames } from "../../src/server/post/render-effects.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { audioOnsets, barcodeFrames, probeJson } from "../support/measure.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const SID = "shorts-effects-0001";
const DURATION = 40;
const EVENTS = [3000, 14_000, 25_000, 36_000];
/** Three excerpts of 3 s, each with the tone one second in: the tones are at 25 s, 3 s and 36 s of the recording. */
const SEGMENTS = [{ s: 24_000, e: 27_000 }, { s: 2000, e: 5000 }, { s: 35_000, e: 38_000 }];
const FRAME_MS = 1000 / 30;

describe("effects parameters", () => {
  it("reads the defaults as no effect and refuses values it cannot honour", () => {
    expect(parseEffects(undefined)).toEqual(NO_EFFECTS);
    expect(parseEffects({})).toEqual(NO_EFFECTS);
    expect(parseEffects({ hook: "Listen", transitions: "slide", pushIn: true, progressBar: true, endCard: { title: "T", line: "L" } })).toEqual({ hook: "Listen", transitions: "slide", pushIn: true, progressBar: true, endCard: { title: "T", line: "L" }, hookMs: 2000, audioFade: false, accent: null });
    expect(parseEffects({ hookMs: 4000, audioFade: true, accent: "#ffe14d" })).toMatchObject({ hookMs: 4000, audioFade: true, accent: "#FFE14D" });
    for (const bad of [{ hookMs: 2500 }, { accent: "#fff" }, { audioFade: "on" }]) expect(() => parseEffects(bad)).toThrow();
    for (const bad of ["x", [], { transitions: "wipe" }, { pushIn: "yes" }, { hook: "" }, { hook: "x".repeat(200) }, { endCard: { title: "T" } }, { unknown: true }]) {
      expect(() => parseEffects(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("overlaps joins by the nominal length in frames, never more than a third of the shortest excerpt, and never for one excerpt", () => {
    expect(joinOverlapFrames("cut", 30, [90, 90])).toBe(0);
    expect(joinOverlapFrames("crossfade", 30, [90, 90, 90])).toBe(9);
    expect(joinOverlapFrames("slide", 30, [90, 90])).toBe(8);
    expect(joinOverlapFrames("crossfade", 30, [90])).toBe(0);
    expect(joinOverlapFrames("crossfade", 30, [90, 12])).toBe(4);
    expect(joinOverlapFrames("crossfade", 30, [90, 5])).toBe(0);
  });
});

describe("transitions and the push-in belong between excerpts", () => {
  it("the video graph has one join for two excerpts, however many pieces an edit made of the first", () => {
    // two excerpts: the first is 270 + 90 frames in two pieces (frames of the excerpt, not of the piece), the second 90 frames
    const graph = programEffectsGraph({ label: "[v]", canvas: { width: 1080, height: 1920 }, fps: 30, pieceFrames: [360, 90], overlapFrames: 9, transition: "crossfade", pushIn: true, progressBar: false });
    expect(graph.lines.filter((line) => line.includes("xfade="))).toHaveLength(1);
    // two trims cut the excerpts out of the program, four more cut each excerpt into its body, the tail of the first and the head of the second (the overlap)
    expect(graph.lines.filter((line) => line.includes("trim=start_frame="))).toHaveLength(6);
    expect(programFrames([360, 90], 9)).toBe(441);
  });

  it("the sound overlaps once: the pieces of one excerpt are joined plainly, then the excerpts are mixed with one delay", () => {
    const kept = [{ s: 20_000, e: 26_000 }, { s: 27_000, e: 30_000 }, { s: 2000, e: 5000 }];
    const audio = audioProgramGraph(1, kept, 40_000, undefined, undefined, 300, [2, 1]);
    expect(audio.graph.match(/adelay=/g)).toHaveLength(1);
    expect(audio.graph).toContain("concat=n=2:v=0:a=1,afade=t=out:st=8.700000:d=0.300000[g0]");
    expect(audio.graph).toContain("[g0][g1]amix=inputs=2");
    // without transitions the pieces are joined as before, whatever the excerpts
    const plain = audioProgramGraph(1, kept, 40_000, undefined, undefined, 0, [2, 1]);
    expect(plain.graph).toContain("[k0][k1][k2]concat=n=3:v=0:a=1[cat]");
  });
});

describe.runIf(hasFfmpeg())("effects of a rendered short", () => {
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const post = (route: string, json: unknown) => api(server, "POST", url(route), { token, json });
  const dir = () => `${server.dir}/post/${SID}`;

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" });
    await makeSyntheticSession({ sessionId: SID, storageDir: server.dir, durationSec: DURATION, eventsMs: EVENTS, participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }], cameraSize: "1280x720", cameraFps: 30, cameraPicture: "barcode" });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await post("/jobs", { kind: "conform" });
    await server.app.post.idle();
    // words inside the excerpts, for the captions
    const words = [["late", 24_300, 24_700], ["signal", 24_800, 25_300], ["early", 2300, 2700], ["story", 2800, 3300], ["last", 35_300, 35_700], ["word", 35_800, 36_300]].map(([text, s, e]) => ({ t: text as string, s: s as number, e: e as number, src: "p1-anna-audio", pid: "p1-anna" }));
    await writeFile(path.join(dir(), "transcript.json"), JSON.stringify({ schemaVersion: 1, lang: "en", engine: "test", model: "test", createdAtMs: 0, speakers: [{ pid: "p1-anna", name: "Anna" }], words, bleedDropped: 0, stats: { engineWallSec: 0, speechSec: 0, audioSec: 0 } }));
  }, 180_000);

  afterAll(async () => {
    await server.close();
  });

  const exportsOf = async () => ((await api(server, "GET", url("/exports"), { token })).body as { exports: { id: string; file: string; durationMs: number }[] }).exports;
  async function render(params: Record<string, unknown>): Promise<{ file: string; durationMs: number; wallMs: number }> {
    const before = (await exportsOf()).map((item) => item.id);
    const queued = await post("/jobs", { kind: "render", params: { segments: SEGMENTS, ...params } });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    await server.app.post.idle();
    const jobs = ((await api(server, "GET", url("/jobs"), { token })).body as { jobs: { id: string; status: string; error?: string; result?: { wallMs: number } }[] }).jobs;
    const job = jobs.find((item) => item.id === (queued.body as { id: string }).id);
    expect(job?.status, job?.error).toBe("done");
    const record = (await exportsOf()).find((item) => !before.includes(item.id)) as { file: string; durationMs: number };
    return { file: `${dir()}/${record.file}`, durationMs: record.durationMs, wallMs: job?.result?.wallMs ?? 0 };
  }

  /** The signed error (ms) between the sound and the picture of each tone: the picture shows the source frame of the tone at `pictureMs`, the tone is heard at its onset. */
  async function syncErrors(file: string): Promise<number[]> {
    const codes = await barcodeFrames(file, 1.5);
    const tones = await audioOnsets(file);
    const sources = [25_000, 3000, 36_000];
    expect(tones).toHaveLength(3);
    return sources.map((source, index) => {
      const target = Math.round((source / 1000) * 30);
      let best = 0;
      codes.forEach((code, frame) => {
        if (Math.abs(code - target) < Math.abs((codes[best] as number) - target)) best = frame;
      });
      expect(Math.abs((codes[best] as number) - target)).toBeLessThanOrEqual(1);
      return (tones[index] as number) - best * FRAME_MS;
    });
  }

  it("a hard cut keeps the sum of the excerpts, and the sound is in step with the picture (the baseline)", async () => {
    const out = await render({ preset: "youtube-1080p30" });
    expect(Math.abs(out.durationMs - 9000)).toBeLessThanOrEqual(FRAME_MS + 1);
    const errors = await syncErrors(out.file);
    console.info(`effects bench: hard cut sync errors ${errors.map((e) => e.toFixed(1)).join(", ")} ms, wall ${out.wallMs} ms`);
    for (const error of errors) expect(Math.abs(error)).toBeLessThanOrEqual(FRAME_MS);
  }, 180_000);

  it.each([
    ["crossfade", 300],
    ["slide", Math.round((8 / 30) * 1000)],
  ])("a %s at the joins shortens the file by the overlaps and keeps sound and picture within one frame", async (transitions, overlapMs) => {
    const out = await render({ preset: "youtube-1080p30", effects: { transitions } });
    // three excerpts of 3 s with two joins that overlap
    expect(Math.abs(out.durationMs - (9000 - 2 * overlapMs))).toBeLessThanOrEqual(FRAME_MS + 1);
    const probed = (await probeJson(out.file, ["-show_format"])) as { format: { duration: string } };
    expect(Math.abs(Number(probed.format.duration) * 1000 - out.durationMs)).toBeLessThanOrEqual(FRAME_MS * 2);
    const errors = await syncErrors(out.file);
    console.info(`effects bench: ${transitions} sync errors ${errors.map((e) => e.toFixed(1)).join(", ")} ms, wall ${out.wallMs} ms`);
    for (const error of errors) expect(Math.abs(error)).toBeLessThanOrEqual(FRAME_MS);
  }, 180_000);

  it("an excerpt split by an edit of the episode and a second excerpt give exactly one transition, at the join: the length is the kept parts minus that one overlap", async () => {
    // the episode edit removes 26 s to 27 s, inside the first excerpt (20 s to 30 s): it plays as 20 s to 26 s and 27 s to 30 s, a plain cut between them
    await writeFile(path.join(dir(), "edl.json"), JSON.stringify({ schemaVersion: 1, rev: 1, updatedAtMs: 0, removed: [{ s: 26_000, e: 27_000 }] }));
    try {
      const segments = [{ s: 20_000, e: 30_000 }, { s: 2000, e: 5000 }];
      const out = await render({ preset: "youtube-1080p30", segments, effects: { transitions: "crossfade", pushIn: true } });
      // 6 s + 3 s + 3 s of sound and picture, less one 0.3 s overlap (the join between the excerpts); a transition at the cut inside the first excerpt would make it 11.4 s
      expect(Math.abs(out.durationMs - 11_700)).toBeLessThanOrEqual(FRAME_MS + 1);
      const probed = (await probeJson(out.file, ["-show_format"])) as { format: { duration: string } };
      expect(Math.abs(Number(probed.format.duration) * 1000 - out.durationMs)).toBeLessThanOrEqual(FRAME_MS * 2);
      // the tone of the first excerpt (25 s of the recording) plays 5 s in; the tone of the second (3 s) 1 s into an excerpt that starts at 9 s less the overlap
      const tones = await audioOnsets(out.file);
      expect(tones).toHaveLength(2);
      [5000, 9700].forEach((expected, index) => expect(Math.abs((tones[index] as number) - expected), `tone ${index}`).toBeLessThanOrEqual(FRAME_MS + 40));
      // with hard cuts the same short is the sum of the kept parts
      const cut = await render({ preset: "youtube-1080p30", segments });
      expect(Math.abs(cut.durationMs - 12_000)).toBeLessThanOrEqual(FRAME_MS + 1);
    } finally {
      await rm(path.join(dir(), "edl.json"), { force: true });
    }
  }, 240_000);

  it("the end card is appended after the program and the push-in and progress bar do not change its length", async () => {
    const out = await render({ preset: "youtube-1080p30", effects: { pushIn: true, progressBar: true, endCard: { title: "The late tone first", line: "Full episode in the description" } } });
    expect(Math.abs(out.durationMs - (9000 + END_CARD_MS))).toBeLessThanOrEqual(FRAME_MS + 1);
    const probed = (await probeJson(out.file, ["-show_streams", "-show_format"])) as { streams: Record<string, string | number>[]; format: { duration: string } };
    expect(Math.abs(Number(probed.format.duration) * 1000 - out.durationMs)).toBeLessThanOrEqual(FRAME_MS * 2);
    expect(probed.streams.map((stream) => stream.codec_type).sort()).toEqual(["audio", "video"]);
    // the tones stay where they were (the card only adds silence after the last frame)
    const tones = await audioOnsets(out.file);
    expect(tones).toHaveLength(3);
    [1000, 4000, 7000].forEach((expected, index) => expect(Math.abs((tones[index] as number) - expected)).toBeLessThanOrEqual(FRAME_MS + 40));
  }, 180_000);

  it("renders a vertical short with every effect: the length, the pop captions and the hook card inside the safe area, and the wall time", async () => {
    const effects = { hook: "Listen to the late tone first", transitions: "crossfade", pushIn: true, progressBar: true, endCard: { title: "The late tone first", line: "Full episode in the description" } };
    const out = await render({ preset: "vertical-1080p30", captions: { style: "pop" }, effects, clip: "clip-all-effects" });
    expect(Math.abs(out.durationMs - (9000 - 2 * 300 + END_CARD_MS))).toBeLessThanOrEqual(FRAME_MS + 1);
    const probed = (await probeJson(out.file, ["-show_streams"])) as { streams: Record<string, string | number>[] };
    const video = probed.streams.find((stream) => stream.codec_type === "video") as Record<string, string | number>;
    expect([video.width, video.height]).toEqual([1080, 1920]);
    console.info(`effects bench: all effects, vertical 1080x1920, ${(out.durationMs / 1000).toFixed(1)} s file, wall ${out.wallMs} ms`);
    // the boxes the captions and the hook card occupy, on the timeline of the short with the joins overlapped, are inside the safe area
    const canvas = { width: 1080, height: 1920 };
    const style = captionStyleById("pop");
    if (!style) throw new Error("no pop style");
    const transcript = JSON.parse(await readFile(path.join(dir(), "transcript.json"), "utf8")) as { words: Parameters<typeof wordsOnSegments>[0] };
    const events = layoutCaptions(wordsOnSegments(transcript.words, SEGMENTS, 300), canvas, style);
    expect(events.length).toBeGreaterThan(0);
    for (const box of captionBoxes(events, canvas, style)) expect(insideRect(box, safeArea(canvas)), JSON.stringify(box)).toBe(true);
    expect(insideRect(hookCardLayout(effects.hook, canvas).rect, safeArea(canvas))).toBe(true);
    // a long hook is cut and still fits
    expect(insideRect(hookCardLayout("A very long opening line ".repeat(8), canvas).rect, safeArea(canvas))).toBe(true);
    // frames for a look at each effect, when asked for
    const shots = process.env.SHORTS_EFFECTS_SHOTS;
    if (shots) {
      await mkdir(shots, { recursive: true });
      for (const [name, at] of [["hook-and-pop", 0.9], ["push-in-progress", 5.2], ["crossfade-join", 2.85], ["end-card", 9.0]] as const) {
        execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(at), "-i", out.file, "-frames:v", "1", path.join(shots, `effect-${name}.png`)]);
      }
    }
  }, 240_000);

  it("a 30 s vertical short with every effect: the length and the wall time", async () => {
    const segments = [{ s: 2000, e: 12_000 }, { s: 14_000, e: 24_000 }, { s: 26_000, e: 36_000 }];
    const effects = { hook: "Listen to this", transitions: "crossfade", pushIn: true, progressBar: true, endCard: { title: "Thirty seconds", line: "Full episode in the description" } };
    const out = await render({ preset: "vertical-1080p30", segments, captions: { style: "pop" }, effects, clip: "clip-thirty" });
    expect(Math.abs(out.durationMs - (30_000 - 2 * 300 + END_CARD_MS))).toBeLessThanOrEqual(FRAME_MS + 1);
    console.info(`effects bench: 30 s short (3 x 10 s), every effect, 1080x1920, ${(out.durationMs / 1000).toFixed(1)} s file, wall ${out.wallMs} ms`);
  }, 300_000);

  it("the pop preset scales the spoken word and the hook card slides in over its two seconds, in the ASS file", () => {
    const canvas = { width: 1080, height: 1920 };
    const style = captionStyleById("pop");
    if (!style) throw new Error("no pop style");
    const events = layoutCaptions([{ t: "hello", s: 0, e: 400, src: "a", pid: "p" }, { t: "there", s: 450, e: 900, src: "a", pid: "p" }], canvas, style);
    const ass = toAss(events, canvas, style, { hook: { text: "Hook text", startMs: 0, endMs: 2000 } });
    expect(ass).toMatch(/\\t\(0,70,\\fscx118\\fscy118\)\\t\(70,200,\\fscx100\\fscy100\)/u);
    expect(ass).toMatch(/Dialogue: 1,0:00:00\.00,0:00:02\.00,Hook,,0,0,0,,\{\\an7\\move\(/u);
    expect(toAss(events, canvas, style)).not.toContain("Hook");
  });

  it("refuses effects that are not valid", async () => {
    for (const effects of ["x", { transitions: "wipe" }, { hook: "" }, { endCard: { title: "T" } }]) {
      expect((await post("/jobs", { kind: "render", params: { preset: "youtube-1080p30", segments: SEGMENTS, effects } })).status, JSON.stringify(effects)).toBe(400);
    }
  });
});

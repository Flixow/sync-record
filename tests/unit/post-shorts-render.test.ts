// Shorts made of excerpts in an order of their own: the final render and the rough cut both play the segments in the order
// given, even when it is not the order of the recording. Synthetic recording: a tone and a flash every 11 s from 3 s, and a
// barcode in the picture that says which source frame each output frame came from.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { audioOnsets, barcodeFrames, barcodeJumps, probeJson } from "../support/measure.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const SID = "shorts-order-0001";
const DURATION = 40;
const EVENTS = [3000, 14_000, 25_000, 36_000];
/** The tone at 25 s plays first, then the one at 3 s, then 36 s: the reverse of the recording. */
const SEGMENTS = [{ s: 24_000, e: 27_000 }, { s: 2000, e: 5000 }, { s: 35_000, e: 38_000 }];

describe.runIf(hasFfmpeg())("shorts in the order of the model", () => {
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const post = (route: string, json: unknown) => api(server, "POST", url(route), { token, json });

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" });
    await makeSyntheticSession({ sessionId: SID, storageDir: server.dir, durationSec: DURATION, eventsMs: EVENTS, participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }], cameraSize: "1280x720", cameraFps: 30, cameraPicture: "barcode" });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await post("/jobs", { kind: "conform" });
    await server.app.post.idle();
  }, 180_000);

  afterAll(async () => {
    await server.close();
  });

  const jobs = async () => ((await api(server, "GET", url("/jobs"), { token })).body as { jobs: { id: string; kind: string; status: string; error?: string; result?: Record<string, unknown> }[] }).jobs;

  it("renders the excerpts in the given order, with the tones in step with the pictures", async () => {
    const queued = await post("/jobs", { kind: "render", params: { preset: "youtube-1080p30", segments: SEGMENTS, clip: "clip-c3-order" } });
    expect(queued.status).toBe(202);
    await server.app.post.idle();
    const exports = ((await api(server, "GET", url("/exports"), { token })).body as { exports: { file: string; durationMs: number }[] }).exports;
    const record = exports[0] as { file: string; durationMs: number };
    expect(Math.abs(record.durationMs - 9000)).toBeLessThanOrEqual(1000 / 30 + 1);
    const file = `${server.dir}/post/${SID}/${record.file}`;
    // the pictures: three runs of consecutive source frames that start at 24 s, 2 s and 35 s
    const codes = await barcodeFrames(file, 1.5);
    const starts = [codes[0] as number, ...barcodeJumps(codes).map((jump) => (codes[jump.atFrame] as number))];
    expect(starts).toHaveLength(3);
    SEGMENTS.forEach((segment, index) => expect(Math.abs((starts[index] as number) - Math.round((segment.s / 1000) * 30))).toBeLessThanOrEqual(3));
    // the sound: the tone of the first excerpt (25 s, one second in) comes first, then 3 s, then 36 s
    const tones = await audioOnsets(file);
    expect(tones).toHaveLength(3);
    [1000, 4000, 7000].forEach((expected, index) => expect(Math.abs((tones[index] as number) - expected)).toBeLessThanOrEqual(1000 / 30 + 40));
  }, 180_000);

  it("refuses segments together with a range, and segments that are not a list of valid ranges", async () => {
    expect((await post("/jobs", { kind: "render", params: { preset: "youtube-1080p30", segments: SEGMENTS, range: { s: 0, e: 5000 } } })).status).toBe(400);
    for (const segments of [[], [{ s: 5000, e: 1000 }], "x", [1, 2], Array.from({ length: 7 }, (_, i) => ({ s: i * 1000, e: i * 1000 + 500 }))]) {
      expect((await post("/jobs", { kind: "render", params: { preset: "youtube-1080p30", segments } })).status, JSON.stringify(segments)).toBe(400);
    }
  });

  it("makes a small vertical rough cut in the same order, without an export record or captions", async () => {
    const before = ((await api(server, "GET", url("/exports"), { token })).body as { exports: unknown[] }).exports.length;
    const queued = await post("/jobs", { kind: "short-preview", params: { clip: "clip-c3-order", segments: SEGMENTS } });
    expect(queued.status).toBe(202);
    await server.app.post.idle();
    const job = (await jobs()).find((item) => item.kind === "short-preview");
    expect(job?.status, job?.error).toBe("done");
    const result = job?.result as { file: string; kind: string; durationMs: number; bytes: number };
    expect(result).toMatchObject({ kind: "video", file: "previews/clip-c3-order.mp4" });
    expect(result.bytes).toBeGreaterThan(1000);
    const file = `${server.dir}/post/${SID}/${result.file}`;
    const probe = (await probeJson(file, ["-show_streams", "-show_format"])) as { streams: Record<string, string | number>[]; format: Record<string, string> };
    const video = probe.streams.find((stream) => stream.codec_type === "video") as Record<string, string | number>;
    expect([video.width, video.height]).toEqual([540, 960]);
    expect(Math.abs(Number(probe.format.duration) - 9)).toBeLessThanOrEqual(0.15);
    const tones = await audioOnsets(file);
    expect(tones).toHaveLength(3);
    [1000, 4000, 7000].forEach((expected, index) => expect(Math.abs((tones[index] as number) - expected)).toBeLessThanOrEqual(1000 / 30 + 40));
    // the rough cut is a preview: no export record, and the file is served like any media of the project
    expect(((await api(server, "GET", url("/exports"), { token })).body as { exports: unknown[] }).exports).toHaveLength(before);
    const mediaToken = (await api(server, "POST", `/api/sessions/${SID}/media-token`, { token, json: {} })).body.mediaToken as string;
    const media = await fetch(`${server.base}/api/sessions/${SID}/project/media/${result.file}?token=${encodeURIComponent(mediaToken)}`);
    expect(media.status).toBe(200);
    expect(media.headers.get("content-type")).toContain("video/mp4");
    await media.arrayBuffer();
  }, 180_000);

  it("saves an approved compilation with its excerpts in order and its hook, and refuses a broken one", async () => {
    const put = (baseRev: number, clips: unknown[]) => api(server, "PUT", url("/clips"), { token, json: { baseRev, clips } });
    const clip = { id: "clip-c3-order", parentSid: SID, s: 2000, e: 38_000, preset: "vertical-1080p30", name: "The late tone first", hook: "Listen to this", segments: SEGMENTS };
    const saved = await put(0, [clip]);
    expect(saved.status).toBe(200);
    const read = (await api(server, "GET", url("/clips"), { token })).body as { clips: { segments?: { s: number; e: number }[]; hook?: string; s: number; e: number }[] };
    expect(read.clips[0]).toMatchObject({ hook: "Listen to this", segments: SEGMENTS, s: 2000, e: 38_000 });
    const rev = (saved.body as { rev: number }).rev;
    for (const bad of [{ ...clip, segments: [SEGMENTS[0]] }, { ...clip, segments: [{ s: 5000, e: 1000 }, SEGMENTS[0]] }, { ...clip, hook: "h".repeat(500) }]) {
      expect((await put(rev, [bad])).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("refuses a rough cut with a bad clip id or bad segments", async () => {
    expect((await post("/jobs", { kind: "short-preview", params: { clip: "../x", segments: SEGMENTS } })).status).toBe(400);
    expect((await post("/jobs", { kind: "short-preview", params: { clip: "clip-c3-order", segments: [] } })).status).toBe(400);
    expect((await post("/jobs", { kind: "short-preview", params: { segments: SEGMENTS } })).status).toBe(400);
  });

  it("renders a compilation over an episode cut with captions on the short's own timeline, and the cut comes out of the excerpt", async () => {
    // a cut in the middle of the first excerpt (24 s to 27 s): the excerpt plays as 24-25 s and 26-27 s
    expect((await api(server, "PUT", url("/edl"), { token, json: { baseRev: 0, removed: [{ s: 25_000, e: 26_000 }] } })).status).toBe(200);
    const words = [["late", 24_200, 24_600], ["gone", 25_200, 25_600], ["tail", 26_300, 26_700], ["early", 2200, 2600], ["last", 36_000, 36_400]].map(([text, s, e]) => ({ t: text as string, s: s as number, e: e as number, src: "p1-anna-audio", pid: "p1-anna" }));
    await writeFile(path.join(server.dir, "post", SID, "transcript.json"), JSON.stringify({ schemaVersion: 1, lang: "en", engine: "test", model: "test", createdAtMs: 0, speakers: [{ pid: "p1-anna", name: "Anna" }], words, bleedDropped: 0, stats: { engineWallSec: 0, speechSec: 0, audioSec: 0 } }));
    const before = ((await api(server, "GET", url("/exports"), { token })).body as { exports: { id: string }[] }).exports.map((item) => item.id);
    expect((await post("/jobs", { kind: "render", params: { preset: "youtube-1080p30", segments: SEGMENTS, captions: { style: "clean" }, clip: "clip-c3-cut" } })).status).toBe(202);
    await server.app.post.idle();
    const exports = ((await api(server, "GET", url("/exports"), { token })).body as { exports: { id: string; file: string; durationMs: number }[] }).exports;
    const record = exports.find((item) => !before.includes(item.id)) as { file: string; durationMs: number };
    // 1 s + 1 s + 3 s + 3 s of what is left of the three excerpts
    expect(Math.abs(record.durationMs - 8000)).toBeLessThanOrEqual(1000 / 30 + 1);
    const file = `${server.dir}/post/${SID}/${record.file}`;
    const srt = await readFile(file.replace(/\.mp4$/, ".srt"), "utf8");
    expect(srt).not.toContain("gone");
    expect(srt.indexOf("late")).toBeGreaterThanOrEqual(0);
    expect(srt.indexOf("late")).toBeLessThan(srt.indexOf("tail"));
    expect(srt.indexOf("tail")).toBeLessThan(srt.indexOf("early"));
    expect(srt.indexOf("early")).toBeLessThan(srt.indexOf("last"));
    // the words sit on the short's own timeline: "late" 0.2 s in, "early" ends at 2.6 s (0.6 s into the second excerpt, which starts at 2 s), "last" 1 s into the third excerpt that starts at 5 s
    expect(srt).toMatch(/00:00:00,200 --> 00:00:02,600\nAnna: late tail early/u);
    expect(srt).toMatch(/00:00:06,000 --> 00:00:06,400\nlast/u);
    // the rough cut follows the cut too
    expect((await post("/jobs", { kind: "short-preview", params: { clip: "clip-c3-cut", segments: SEGMENTS } })).status).toBe(202);
    await server.app.post.idle();
    const job = (await jobs()).find((item) => item.kind === "short-preview" && (item.result as { file?: string } | undefined)?.file === "previews/clip-c3-cut.mp4");
    expect(job?.status, job?.error).toBe("done");
    expect(Math.abs((job?.result as { durationMs: number }).durationMs - 8000)).toBeLessThanOrEqual(1000 / 30 + 1);
  }, 180_000);
});

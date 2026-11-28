// Shorts made of excerpts in an order of their own: the final render and the rough cut both play the segments in the order
// given, even when it is not the order of the recording. Synthetic recording: a tone and a flash every 11 s from 3 s, and a
// barcode in the picture that says which source frame each output frame came from.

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
    const media = await fetch(`${server.base}/api/sessions/${SID}/project/media/${result.file}?token=${encodeURIComponent(token)}`);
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
});

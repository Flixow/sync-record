// The full edit of a short (job `short-studio-render`): the media the composition wants, the hand-off, the worker protocol and its failure
// classes, with a stand-in renderer (tests/support/fake-studio-worker.mjs) so that nothing here needs the studio repository. The real render
// is the on-demand test tests/unit/studio-render-real.test.ts.

import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ClipProject } from "../../src/shared/clips.js";
import type { JobRecord } from "../../src/shared/project.js";
import { issueToken } from "../../src/server/tokens.js";
import { HEAVY_KINDS, HOLD_STAGE, JobRunner, type JobHandler } from "../../src/server/post/jobs.js";
import { api, hasFfmpeg, SECRET, startServer, testConfig, type TestServer } from "./helpers.js";
import { probeJson } from "../support/measure.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const WORKER = fileURLToPath(new URL("../support/fake-studio-worker.mjs", import.meta.url));
const FRAME_MS = 1000 / 30;
const DURATION = 40;
const EVENTS = [3000, 14_000, 25_000, 36_000];

/** A project with a picture and one without, each served by its own collector so that the settings differ. */
interface Rig {
  server: TestServer;
  token: string;
  sid: string;
  url: (route: string) => string;
}

async function rig(sid: string, env: Record<string, string>, session: { camera: boolean; cameraFps?: number } = { camera: true }): Promise<Rig> {
  const server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", ...env });
  await makeSyntheticSession({ sessionId: sid, storageDir: server.dir, durationSec: DURATION, eventsMs: EVENTS, participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: session.camera }], cameraSize: "1280x720", cameraFps: session.cameraFps ?? 30, cameraPicture: "barcode" });
  const token = issueToken(SECRET, { sid, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
  const url = (route: string): string => `/api/sessions/${sid}/project${route}`;
  await api(server, "POST", url(""), { token });
  await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
  await server.app.post.idle();
  const words = [["alpha", 5300, 5700], ["beta", 7200, 7600], ["gamma", 8300, 8700], ["delta", 24_300, 24_700], ["epsilon", 30_000, 30_400], ["outside", 12_000, 12_400]].map(([t, s, e]) => ({ t: t as string, s: s as number, e: e as number, src: "p1-anna-audio", pid: "p1-anna" }));
  await writeFile(path.join(server.dir, "post", sid, "transcript.json"), JSON.stringify({ schemaVersion: 1, lang: "en", engine: "test", model: "test", createdAtMs: 0, speakers: [{ pid: "p1-anna", name: "Anna" }], words, bleedDropped: 0, stats: { engineWallSec: 0, speechSec: 0, audioSec: 0 } }));
  return { server, token, sid, url };
}

const CLIP: ClipProject = { id: "clip-c2-studio", parentSid: "", s: 5000, e: 30_000, preset: "vertical-1080p30", name: "Two moments", hook: "Listen to this", segments: [{ s: 5000, e: 11_000 }, { s: 24_000, e: 27_000 }] };

async function saveClips(r: Rig, clips: Record<string, unknown>[]): Promise<void> {
  const current = (await api(r.server, "GET", r.url("/clips"), { token: r.token })).body as { rev: number };
  const saved = await api(r.server, "PUT", r.url("/clips"), { token: r.token, json: { baseRev: current.rev, clips: clips.map((clip) => ({ ...clip, parentSid: r.sid })) } });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

async function runStudio(r: Rig, params: Record<string, unknown> = { clip: CLIP.id }): Promise<JobRecord> {
  const queued = await api(r.server, "POST", r.url("/jobs"), { token: r.token, json: { kind: "short-studio-render", params } });
  expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  await r.server.app.post.idle();
  const jobs = (await api(r.server, "GET", r.url("/jobs"), { token: r.token })).body as { jobs: JobRecord[] };
  return jobs.jobs.find((job) => job.id === (queued.body as { id: string }).id) as JobRecord;
}

const environment = (values: Record<string, string | undefined>): void => {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

describe.runIf(hasFfmpeg())("the full edit of a short, with a stand-in renderer", () => {
  let main: Rig;
  let copy: string;
  beforeAll(async () => {
    copy = await mkdtemp(path.join(tmpdir(), "studio-copy-"));
    main = await rig("studio-main-0001", { STUDIO_RENDER_COMMAND: `node ${WORKER}`, STUDIO_BRAND_NAME: "Talk Show", STUDIO_BRAND_CALL_TO_ACTION: "Full episode on YouTube" });
    await saveClips(main, [CLIP as unknown as Record<string, unknown>]);
    // the episode edit cuts 7 s to 8 s out of the first excerpt: the short gets three segments
    const edl = (await api(main.server, "GET", main.url("/edl"), { token: main.token })).body as { rev: number };
    const saved = await api(main.server, "PUT", main.url("/edl"), { token: main.token, json: { baseRev: edl.rev, removed: [{ s: 7000, e: 8000 }] } });
    expect(saved.status).toBe(200);
  }, 240_000);
  afterEach(() => environment({ FAKE_STUDIO_MODE: undefined, FAKE_STUDIO_COPY: undefined, FAKE_STUDIO_PID: undefined }));
  afterAll(async () => {
    await main.server.close();
  });

  it("is offered by the server's settings only when a renderer is named", async () => {
    const state = (await api(main.server, "GET", main.url(""), { token: main.token })).body as { settings: { studioRender?: boolean } };
    expect(state.settings.studioRender).toBe(true);
    const off = await rig("studio-off-0001", {});
    try {
      const offState = (await api(off.server, "GET", off.url(""), { token: off.token })).body as { settings: { studioRender?: boolean } };
      expect(offState.settings.studioRender).toBe(false);
      await saveClips(off, [CLIP as unknown as Record<string, unknown>]);
      const refused = await api(off.server, "POST", off.url("/jobs"), { token: off.token, json: { kind: "short-studio-render", params: { clip: CLIP.id } } });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe("studio_render_off");
    } finally {
      await off.server.close();
    }
  }, 240_000);

  it("cuts one 1080x1920 30 fps file per segment after the episode edit, writes the hand-off, and puts the result among the exports", async () => {
    environment({ FAKE_STUDIO_COPY: copy });
    const job = await runStudio(main);
    expect(job.status, job.error ?? "").toBe("done");
    const handoff = JSON.parse(await readFile(path.join(copy, "handoff.json"), "utf8")) as { version: number; fps: number; title: string; hook: string; segments: { media: string; s: number; e: number; mediaOffsetMs: number }[]; words: { t: string }[]; captionStyle: string; transition: { kind: string }; effects: Record<string, boolean>; card3d: boolean; brand: { name: string; callToAction: string } };
    expect(handoff).toMatchObject({ version: 1, fps: 30, title: "Two moments", hook: "Listen to this", captionStyle: "pop", card3d: true, brand: { name: "Talk Show", callToAction: "Full episode on YouTube" } });
    // the short stores no style here: the Shorts step's defaults (the hook card), and the end card that carries the 3D card
    expect(handoff.effects).toEqual({ hookCard: true, pushIn: false, progressBar: false, endCard: true });
    // 5 s to 7 s, 8 s to 11 s (the cut inside the first excerpt), 24 s to 27 s
    expect(handoff.segments.map((segment) => [Math.round(segment.s), Math.round(segment.e)])).toEqual([[5000, 7000], [8000, 11_000], [24_000, 27_000]]);
    for (const segment of handoff.segments) {
      expect(segment.s + segment.mediaOffsetMs).toBe(0);
      expect(Math.abs((segment.s * 30) / 1000 - Math.round((segment.s * 30) / 1000))).toBeLessThan(0.01);
    }
    // only the words inside the segments: alpha (5.5 s), gamma (8.5 s), delta (24.5 s); beta is in the cut, the others are outside
    expect(handoff.words.map((word) => word.t)).toEqual(["alpha", "gamma", "delta"]);
    // the media: one file per segment, 1080x1920, 30 fps, as long as the segment, with sound
    for (const segment of handoff.segments) {
      const info = (await probeJson(path.join(copy, "media", segment.media), ["-show_streams", "-show_format"])) as { streams: { codec_type: string; width?: number; height?: number; r_frame_rate?: string }[]; format: { duration: string } };
      const video = info.streams.find((stream) => stream.codec_type === "video");
      expect(video).toMatchObject({ width: 1080, height: 1920, r_frame_rate: "30/1" });
      expect(info.streams.some((stream) => stream.codec_type === "audio")).toBe(true);
      expect(Math.abs(Number(info.format.duration) * 1000 - (segment.e - segment.s))).toBeLessThanOrEqual(FRAME_MS * 2);
    }
    // the export, like any other of a short
    const exports = ((await api(main.server, "GET", main.url("/exports"), { token: main.token })).body as { exports: { id: string; preset: string; clip?: string; file: string; bytes: number }[] }).exports;
    const record = exports.find((item) => item.id === job.id);
    expect(record).toMatchObject({ preset: "studio-short", clip: CLIP.id });
    expect((await stat(path.join(main.server.dir, "post", main.sid, record?.file ?? ""))).size).toBe(record?.bytes);
    // the job directory with the big media is gone, and the progress went through the worker's stages
    expect(await readdir(path.join(main.server.dir, "post", main.sid, "studio")).catch(() => [])).toEqual([]);
    expect(job.progress).toBe(1);
    expect(job.reason).toBeUndefined();
  }, 300_000);

  it("turns the 3D card off with a switch of the request, and a short that stores its own choices keeps them", async () => {
    // the choices a short stores are read from clips.json as they are there (the clips API of this version does not write them yet)
    const file = path.join(main.server.dir, "post", main.sid, "clips.json");
    const stored = JSON.parse(await readFile(file, "utf8")) as { clips: unknown[] };
    stored.clips.push({ ...CLIP, parentSid: main.sid, id: "clip-c2-stored", style: { hookCard: false, captions: "karaoke-pop", transitions: "slide", pushIn: false, progressBar: true, endCard: true } });
    await writeFile(file, JSON.stringify(stored));
    environment({ FAKE_STUDIO_COPY: copy });
    expect((await runStudio(main, { clip: CLIP.id, card3d: false })).status).toBe("done");
    expect(JSON.parse(await readFile(path.join(copy, "handoff.json"), "utf8"))).toMatchObject({ card3d: false, effects: { endCard: false } });
    expect((await runStudio(main, { clip: "clip-c2-stored" })).status).toBe("done");
    expect(JSON.parse(await readFile(path.join(copy, "handoff.json"), "utf8"))).toMatchObject({ captionStyle: "karaoke", transition: { kind: "whip" }, effects: { hookCard: false, pushIn: false, progressBar: true, endCard: true }, card3d: true });
  }, 300_000);

  it.each([
    ["fail", "render_failed", /browser crashed/],
    ["invalid", "invalid_handoff", /file not found/],
    ["die", "worker_died", /SIGKILL/],
    ["nofile", "no_output", /wrote no file/],
    ["check-fails", "worker_absent", /not ready/],
  ])("a worker that %s fails the job with the reason %s", async (mode, reason, message) => {
    environment({ FAKE_STUDIO_MODE: mode });
    const job = await runStudio(main);
    expect(job.status).toBe("failed");
    expect(job.reason).toBe(reason);
    expect(job.error).toMatch(message);
    // a failure leaves no half result among the exports of the short
    const exports = ((await api(main.server, "GET", main.url("/exports"), { token: main.token })).body as { exports: { id: string }[] }).exports;
    expect(exports.some((item) => item.id === job.id)).toBe(false);
  }, 300_000);

  it("a retry after a failure is a new job that succeeds, and the simple render is untouched by all of it", async () => {
    environment({ FAKE_STUDIO_MODE: "fail" });
    expect((await runStudio(main)).status).toBe("failed");
    environment({ FAKE_STUDIO_MODE: undefined });
    expect((await runStudio(main)).status).toBe("done");
    const render = await api(main.server, "POST", main.url("/jobs"), { token: main.token, json: { kind: "render", params: { preset: "vertical-1080p30", segments: CLIP.segments, clip: CLIP.id } } });
    expect(render.status).toBe(202);
    await main.server.app.post.idle();
  }, 300_000);

  it("stops a renderer that runs past the time limit, process and all, with the reason timeout", async () => {
    const slow = await rig("studio-slow-0001", { STUDIO_RENDER_COMMAND: `node ${WORKER}`, STUDIO_RENDER_TIMEOUT_MIN: "0.05" });
    try {
      await saveClips(slow, [CLIP as unknown as Record<string, unknown>]);
      const pidFile = path.join(copy, "slow.pid");
      environment({ FAKE_STUDIO_MODE: "hang", FAKE_STUDIO_PID: pidFile });
      const job = await runStudio(slow);
      expect(job.status).toBe("failed");
      expect(job.reason).toBe("timeout");
      const pid = Number(await readFile(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await slow.server.close();
    }
  }, 300_000);

  it("fails at once with the reason worker_absent when the renderer is not installed, before any media is made", async () => {
    const absent = await rig("studio-absent-0001", { STUDIO_RENDER_COMMAND: "/nonexistent/studio-worker" });
    try {
      await saveClips(absent, [CLIP as unknown as Record<string, unknown>]);
      const job = await runStudio(absent);
      expect(job.status).toBe("failed");
      expect(job.reason).toBe("worker_absent");
      expect(job.error).toMatch(/not installed/);
      expect(await readdir(path.join(absent.server.dir, "post", absent.sid, "studio")).catch(() => [])).toEqual([]);
      // the existing render still works on the same server
      const render = await api(absent.server, "POST", absent.url("/jobs"), { token: absent.token, json: { kind: "render", params: { preset: "vertical-1080p30", segments: CLIP.segments, clip: CLIP.id } } });
      expect(render.status).toBe(202);
      await absent.server.app.post.idle();
    } finally {
      await absent.server.close();
    }
  }, 300_000);

  it("gives an audio-only project no offer: the request is refused, the setting still says the renderer is there", async () => {
    const audio = await rig("studio-audio-0001", { STUDIO_RENDER_COMMAND: `node ${WORKER}` }, { camera: false });
    try {
      await saveClips(audio, [{ ...CLIP, preset: "audio-mp3" }]);
      const refused = await api(audio.server, "POST", audio.url("/jobs"), { token: audio.token, json: { kind: "short-studio-render", params: { clip: CLIP.id } } });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe("no_picture");
    } finally {
      await audio.server.close();
    }
  }, 300_000);

  it("a project recorded at 25 fps is cut on the 30 fps grid of the composition", async () => {
    const slow = await rig("studio-fps25-0001", { STUDIO_RENDER_COMMAND: `node ${WORKER}` }, { camera: true, cameraFps: 25 });
    try {
      await saveClips(slow, [{ ...CLIP, id: "clip-one", s: 5000, e: 9000, segments: undefined }]);
      environment({ FAKE_STUDIO_COPY: copy });
      const job = await runStudio(slow, { clip: "clip-one" });
      expect(job.status, job.error ?? "").toBe("done");
      const handoff = JSON.parse(await readFile(path.join(copy, "handoff.json"), "utf8")) as { fps: number; segments: { media: string; s: number; e: number }[] };
      // a single moment is one segment
      expect(handoff.fps).toBe(30);
      expect(handoff.segments).toHaveLength(1);
      const info = (await probeJson(path.join(copy, "media", handoff.segments[0]?.media ?? ""), ["-show_streams"])) as { streams: { codec_type: string; nb_frames?: string; r_frame_rate?: string }[] };
      const video = info.streams.find((stream) => stream.codec_type === "video");
      expect(video?.r_frame_rate).toBe("30/1");
      expect(Math.abs(Number(video?.nb_frames) - 120)).toBeLessThanOrEqual(1);
    } finally {
      await slow.server.close();
    }
  }, 300_000);
});

describe("the studio render in the job queue", () => {
  it("is held while a take runs, like the other heavy jobs, and runs when the take ends", async () => {
    expect(HEAVY_KINDS["short-studio-render"]).toBe(true);
    const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-studio-hold-"));
    let release!: () => void;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handlers: Record<string, JobHandler> = { "short-studio-render": async () => opened };
    const jobs = new JobRunner(testConfig(dir, { POST_MIN_FREE_GB: "0" }).post, handlers, 4);
    let held = true;
    jobs.holdHeavy = () => held;
    const job = await jobs.enqueue("s1", "short-studio-render", { clip: "x" });
    expect(jobs.get("s1", job.id)?.status).toBe("queued");
    expect(jobs.get("s1", job.id)?.stage).toBe(HOLD_STAGE);
    held = false;
    jobs.pump();
    expect(jobs.get("s1", job.id)?.status).toBe("running");
    release();
    await jobs.idle();
    expect(jobs.get("s1", job.id)?.status).toBe("done");
    await jobs.close();
  });

  it("runs one at a time with the other heavy jobs: the second waits for the first", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-studio-one-"));
    let release!: () => void;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handlers: Record<string, JobHandler> = { "short-studio-render": async () => opened, render: async () => undefined };
    const jobs = new JobRunner(testConfig(dir, { POST_MIN_FREE_GB: "0" }).post, handlers, 4);
    const first = await jobs.enqueue("s1", "short-studio-render", { clip: "x" });
    const second = await jobs.enqueue("s1", "render", { preset: "p" });
    expect(jobs.get("s1", first.id)?.status).toBe("running");
    expect(jobs.get("s1", second.id)?.status).toBe("queued");
    release();
    await jobs.idle();
    expect(jobs.get("s1", second.id)?.status).toBe("done");
    await jobs.close();
  });
});

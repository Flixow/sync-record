import { describe, expect, it } from "vitest";
import type { ClipProject } from "../../src/shared/clips.js";
import type { JobRecord } from "../../src/shared/project.js";
import { downloadName, estimateMsOf, renderable, renderParamsOf, sameRender, shortView, srtOf, type RenderContext } from "../../src/web/lib/shorts-model.js";
import type { ExportRecord } from "../../src/web/lib/project-api.js";
import { etaWords, stageWords } from "../../src/web/lib/shorts-time.js";

const ctx: RenderContext = { hasVideo: true, transcriptDone: true, endLine: "Full episode in the description" };
const clip: ClipProject = { id: "c1", parentSid: "s", s: 1000, e: 31_000, preset: "vertical-1080p30", name: "Our first episode", hook: "Hook" };

const job = (over: Partial<JobRecord>): JobRecord => ({ id: "j1", sid: "s", kind: "render", params: { clip: "c1", ...renderParamsOf(clip, ctx) }, status: "done", progress: 1, stage: null, error: null, attempts: 1, pid: null, createdAtMs: 1, startedAtMs: 1, endedAtMs: 2, result: { file: "exports/j1/a.mp4" }, ...over });
const record = (over: Partial<ExportRecord> = {}): ExportRecord => ({ id: "j1", preset: "vertical-1080p30", file: "exports/j1/a.mp4", bytes: 10, durationMs: 30_000, createdAtMs: 2, loudnessLufs: null, edlRev: 0, clip: "c1", exists: true, ...over });

describe("shortView", () => {
  it("is done only with a finished job and an existing file", () => {
    expect(shortView(clip, [job({})], [record()], ctx).state).toBe("done");
    expect(shortView(clip, [job({})], [record({ exists: false })], ctx).state).toBe("deleted");
    expect(shortView(clip, [job({})], [], ctx).state).toBe("deleted");
    expect(shortView(clip, [], [], ctx).state).toBe("approved");
  });

  it("follows the newest job and ignores a cancelled one", () => {
    expect(shortView(clip, [job({}), job({ id: "j2", status: "running", createdAtMs: 5 })], [record()], ctx).state).toBe("rendering");
    expect(shortView(clip, [job({}), job({ id: "j2", status: "queued", createdAtMs: 5 })], [record()], ctx).state).toBe("queued");
    expect(shortView(clip, [job({}), job({ id: "j2", status: "canceled", createdAtMs: 5 })], [record()], ctx).state).toBe("done");
    expect(shortView(clip, [job({ status: "failed" })], [], ctx).state).toBe("failed");
  });

  it("says changed only when a render param differs from the job's", () => {
    expect(shortView(clip, [job({})], [record()], ctx).changed).toBe(false);
    const edited: ClipProject = { ...clip, style: { hookCard: true, captions: null, transitions: "cut", pushIn: true, progressBar: false, endCard: false } };
    expect(shortView(edited, [job({})], [record()], ctx).changed).toBe(true);
    const moved: ClipProject = { ...clip, e: 32_000 };
    expect(shortView(moved, [job({})], [record()], ctx).changed).toBe(true);
    // a param the server added to the job is not a change
    expect(sameRender({ ...renderParamsOf(clip, ctx), clip: "c1", sidecars: true }, renderParamsOf(clip, ctx))).toBe(true);
  });

  it("sends the new options as render params", () => {
    const styled: ClipProject = { ...clip, style: { hookCard: true, captions: "pop", transitions: "cut", pushIn: false, progressBar: true, endCard: true, endLine: "Watch it all", captionPosition: "top", accent: "#4ADE80", hookSeconds: 3, audioFade: true } };
    const params = renderParamsOf(styled, ctx) as { captions: unknown; effects: Record<string, unknown> };
    expect(params.captions).toEqual({ style: "pop", position: "top", highlight: "#4ADE80" });
    expect(params.effects).toMatchObject({ hookMs: 3000, audioFade: true, accent: "#4ADE80", endCard: { title: "Our first episode", line: "Watch it all" } });
  });
});

describe("rendering many", () => {
  it("queues approved, deleted and changed shorts, not running or current ones", () => {
    const view = (state: "approved" | "done" | "rendering" | "deleted", changed = false): { clip: ClipProject; view: ReturnType<typeof shortView> } => ({ clip, view: { state, job: undefined, finished: undefined, record: undefined, changed } });
    expect(renderable([view("approved"), view("done"), view("done", true), view("rendering"), view("deleted")]).length).toBe(3);
  });
});

describe("time words", () => {
  it("rounds the estimate and names stages", () => {
    // 30 s of short: 3 s + 30 s * 0.6 = 21 s, rounded to 20
    expect(estimateMsOf(clip, 1)).toBe(20_000);
    expect(stageWords(job({ status: "running", stage: "encode", progress: 0.54 }))).toBe("Building the video 50%");
    expect(stageWords(job({ status: "running", stage: "loudness", progress: 0.01 }))).toBe("Levelling loudness");
    expect(stageWords(job({ status: "running", stage: "encode", progress: 0.99 }))).toBe("Saving the file");
    expect(etaWords(job({ status: "running", timing: { remainingMs: 6000, startsInMs: null, queueAhead: 0 } }))).toBe("a few seconds left");
    expect(etaWords(job({ status: "running", timing: { remainingMs: 16_000, startsInMs: null, queueAhead: 0 } }))).toBe("about 0:15 left");
    expect(etaWords(job({ status: "queued", timing: { remainingMs: 20_000, startsInMs: 41_000, queueAhead: 1 } }))).toBe("starts in about 0:40");
  });

  it("names a download after the short", () => {
    expect(downloadName("Słychać szum, ale nagrywamy dalej", "mp4")).toBe("slychac-szum-ale-nagrywamy-dalej.mp4");
    expect(srtOf("exports/j1/export-vertical-1080p30-c1.mp4")).toBe("exports/j1/export-vertical-1080p30-c1.srt");
  });
});

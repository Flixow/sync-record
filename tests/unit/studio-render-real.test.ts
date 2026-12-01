// ON DEMAND, skipped unless STUDIO_REAL_COMMAND is set: the full edit of a short with the REAL renderer (the Remotion composition of the
// SyncHQStudio repository with its 3D card), end to end through the collector's job queue. It needs a prepared worker of that repository
// (`npm run worker:syncrecord-short -- prepare`, see README.md "The full edit with the real renderer"), ffmpeg, about 6 GiB of free memory
// and several minutes per render. CI does not run it and the studio repository is not a dependency of this one.
//
//   STUDIO_REAL_COMMAND="node --require /path/to/SyncHQStudio/node_modules/tsx/dist/cjs/index.cjs /path/to/SyncHQStudio/src/scripts/syncrecord-short/worker.ts" \
//   STUDIO_REAL_OUT=/some/dir  npx vitest run tests/unit/studio-render-real.test.ts
//
// (the command is split on spaces; use a wrapper script for anything with spaces or a measuring tool in front). STUDIO_REAL_OUT receives
// the finished MP4 of each render and `real-render.json` with what was measured. Synthetic session only: two people, no real recording.

import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClipProject } from "../../src/shared/clips.js";
import type { JobRecord } from "../../src/shared/project.js";
import { studioSegments } from "../../src/server/post/studio-handoff.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { audioOnsets, matchEvents, probeJson, videoFlashOnsets } from "../support/measure.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const COMMAND = process.env.STUDIO_REAL_COMMAND;
const OUT = process.env.STUDIO_REAL_OUT;
const SID = "studio-real-0001";
const FPS = 30;
const FRAME_MS = 1000 / FPS;
const END_CARD_MS = 2500;
/** `flash` (default): a black picture with a flash at each event, so the sound can be measured against the picture and the captions have a flat background. `barcode`: a moving test picture with something to see at the joins; only length and format are checked then. */
const PICTURE = process.env.STUDIO_REAL_PICTURE === "barcode" ? "barcode" : "flash";
/** A tone and a flash in each of the four segments below. */
const EVENTS = [7500, 12_000, 29_000, 46_500];
const CLIP: ClipProject = { id: "clip-c3-real", parentSid: SID, s: 6000, e: 49_000, preset: "vertical-1080p30", name: "Two people, three excerpts", hook: "The second excerpt comes with a cut", segments: [{ s: 6000, e: 14_000 }, { s: 26_000, e: 32_000 }, { s: 44_000, e: 49_000 }] };
const WORDS: [string, number, number, string][] = [
  ["Montaż", 6400, 6800, "p1-anna"], ["zaczyna", 6900, 7300, "p1-anna"], ["się", 7400, 7600, "p1-anna"],
  ["teraz", 10_300, 10_700, "p2-ben"], ["dobrze", 11_000, 11_400, "p2-ben"], ["słychać", 12_300, 12_800, "p2-ben"],
  ["trzeci", 26_500, 26_900, "p1-anna"], ["fragment", 27_300, 27_800, "p1-anna"], ["rozmowy", 30_000, 30_500, "p1-anna"],
  ["ostatni", 44_500, 44_900, "p2-ben"], ["cytat", 45_200, 45_600, "p2-ben"], ["dziękuję", 47_800, 48_400, "p2-ben"],
].map(([t, s, e, pid]) => [t, s, e, pid] as [string, number, number, string]);

/** The overlap in frames the composition gives each join (docs of the composition, `planShort`): the wanted frames, at most half of the room. */
function overlapFrames(segmentFrames: number[], durationMs: number): number[] {
  const wanted = Math.round((durationMs * FPS) / 1000);
  return segmentFrames.slice(0, -1).map((frames, i) => Math.max(0, Math.min(wanted, Math.floor((Math.min(frames, segmentFrames[i + 1] as number) - 4) / 2))));
}

describe.runIf(Boolean(COMMAND) && Boolean(OUT) && hasFfmpeg())("the full edit with the real renderer (on demand)", () => {
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const metrics: Record<string, unknown>[] = [];

  beforeAll(async () => {
    const meminfo = await readFile("/proc/meminfo", "utf8");
    const availableKiB = Number(/MemAvailable:\s+(\d+)/.exec(meminfo)?.[1]);
    if (!(availableKiB >= 6 * 1024 * 1024)) throw new Error(`the real render needs 6 GiB available, this machine has ${(availableKiB / 1024 / 1024).toFixed(1)} GiB`);
    metrics.push({ memAvailableGiBBefore: Number((availableKiB / 1024 / 1024).toFixed(1)) });
    await mkdir(OUT as string, { recursive: true });
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", STUDIO_RENDER_COMMAND: COMMAND as string, STUDIO_RENDER_TIMEOUT_MIN: "30", STUDIO_BRAND_NAME: "Rozmowy z Kodem", STUDIO_BRAND_CALL_TO_ACTION: "Cały odcinek na YouTube" });
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: server.dir,
      durationSec: 60,
      eventsMs: EVENTS,
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true },
        { name: "Ben", startOffsetMs: 250, audioPpm: 0, clientClockPpm: 0, camera: true },
      ],
      cameraSize: "1280x720",
      cameraFps: 30,
      cameraPicture: PICTURE,
    });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
    const dir = path.join(server.dir, "post", SID);
    await writeFile(path.join(dir, "transcript.json"), JSON.stringify({ schemaVersion: 1, lang: "pl", engine: "test", model: "test", createdAtMs: 0, speakers: [{ pid: "p1-anna", name: "Anna" }, { pid: "p2-ben", name: "Ben" }], words: WORDS.map(([t, s, e, pid]) => ({ t, s, e, pid, src: `${pid}-audio` })), bleedDropped: 0, stats: { engineWallSec: 0, speechSec: 0, audioSec: 0 } }));
    // the approved short, with the transition the short stores (a whip pan at the joins)
    await writeFile(path.join(dir, "clips.json"), JSON.stringify({ schemaVersion: 1, rev: 1, updatedAtMs: Date.now(), clips: [{ ...CLIP, style: { hookCard: true, captions: null, transitions: "slide", pushIn: true, progressBar: true, endCard: true } }] }));
    // the episode edit cuts one second out of the first excerpt
    const edl = (await api(server, "GET", url("/edl"), { token })).body as { rev: number };
    expect((await api(server, "PUT", url("/edl"), { token, json: { baseRev: edl.rev, removed: [{ s: 9000, e: 10_000 }] } })).status).toBe(200);
  }, 300_000);

  afterAll(async () => {
    await writeFile(path.join(OUT as string, "real-render.json"), JSON.stringify(metrics, null, 2));
    await server.close();
  });

  async function render(label: string, card3d: boolean): Promise<void> {
    const startedAt = Date.now();
    const queued = await api(server, "POST", url("/jobs"), { token, json: { kind: "short-studio-render", params: { clip: CLIP.id, card3d } } });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    await server.app.post.idle();
    const job = ((await api(server, "GET", url("/jobs"), { token })).body as { jobs: JobRecord[] }).jobs.find((item) => item.id === (queued.body as { id: string }).id) as JobRecord;
    expect(job.status, `${job.reason}: ${job.error}`).toBe("done");
    const record = ((await api(server, "GET", url("/exports"), { token })).body as { exports: { id: string; file: string; durationMs: number }[] }).exports.find((item) => item.id === job.id) as { file: string; durationMs: number };
    const file = path.join(server.dir, "post", SID, record.file);
    await copyFile(file, path.join(OUT as string, `short-${label}.mp4`));

    // the length: the four segments less what each whip join overlaps, plus the end card
    const kept = studioSegments(CLIP, { removed: [{ s: 9000, e: 10_000 }] }, 60_000);
    expect(kept).toHaveLength(4);
    const frames = kept.map((range) => Math.round((range.e - range.s) / FRAME_MS));
    const overlaps = overlapFrames(frames, 250);
    const contentFrames = frames.reduce((sum, n) => sum + n, 0) - overlaps.reduce((sum, n) => sum + n, 0);
    const expectedMs = (contentFrames / FPS) * 1000 + END_CARD_MS;
    const probed = (await probeJson(file, ["-show_streams", "-show_format"])) as { streams: { codec_type: string; width?: number; height?: number; r_frame_rate?: string }[]; format: { duration: string } };
    const video = probed.streams.find((stream) => stream.codec_type === "video");
    expect(video).toMatchObject({ width: 1080, height: 1920, r_frame_rate: "30/1" });
    const lengthMs = Number(probed.format.duration) * 1000;
    expect(Math.abs(lengthMs - expectedMs)).toBeLessThanOrEqual(FRAME_MS + 1);

    // picture against sound: the flash and the tone of each event, as heard and seen in the finished file
    const starts: number[] = [];
    let at = 0;
    kept.forEach((range, i) => {
      starts.push(at);
      at += (frames[i] as number) * FRAME_MS - (overlaps[i] ?? 0) * FRAME_MS;
    });
    const expected = EVENTS.map((event) => {
      const i = kept.findIndex((range) => event >= range.s && event < range.e);
      return (starts[i] as number) + (event - (kept[i] as { s: number }).s);
    });
    if (PICTURE !== "flash") {
      metrics.push({ label, card3d, picture: PICTURE, lengthMs, expectedMs });
      return;
    }
    const tones = await audioOnsets(file);
    const flashes = await videoFlashOnsets(file, FPS);
    const toneMatch = matchEvents(expected, tones);
    const flashMatch = matchEvents(expected, flashes);
    const syncErrors = expected.map((_, i) => (toneMatch.errorsMs[i] as number) - (flashMatch.errorsMs[i] as number));
    metrics.push({ label, card3d, jobWallMs: job.result?.wallMs, mediaMs: job.result?.mediaMs, workerMs: job.result?.workerMs, lengthMs, expectedMs, segmentsMs: kept.map((range) => range.e - range.s), overlapsFrames: overlaps, syncErrorsMs: syncErrors.map((e) => Number(e.toFixed(1))), toneErrorsMs: toneMatch.errorsMs.map((e) => Number(e.toFixed(1))), flashErrorsMs: flashMatch.errorsMs.map((e) => Number(e.toFixed(1))), bytes: (job.result as { bytes?: number }).bytes, totalWallMs: Date.now() - startedAt });
    expect(toneMatch.missing).toBe(0);
    expect(flashMatch.missing).toBe(0);
    for (const error of syncErrors) expect(Math.abs(error)).toBeLessThanOrEqual(FRAME_MS);
  }

  it("renders the approved short with the 3D card", async () => {
    await render("3d-on", true);
  }, 1_800_000);

  it.skipIf(PICTURE !== "flash")("renders it again with the 3D card switched off", async () => {
    await render("3d-off", false);
  }, 1_800_000);
});

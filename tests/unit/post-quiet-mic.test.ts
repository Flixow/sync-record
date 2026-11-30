import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AsrEngine, AsrSession, AsrWord } from "../../src/server/post/asr.js";
import { activityTracks } from "../../src/server/post/layout-plan.js";
import { issueToken } from "../../src/server/tokens.js";
import { referenceDb } from "../../src/shared/mic-balance.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const run = promisify(execFile);
const SID = "quiet-mic-fixture-0001";
const ANNA_HZ = 900;
const BARTEK_HZ = 1050;

async function peakNear(file: string, hz: number): Promise<number> {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostdin", "-i", file, "-af", `bandpass=f=${hz}:width_type=h:w=30,volumedetect`, "-f", "null", "-"]);
  const max = /max_volume: (-?[\d.]+) dB/.exec(stderr)?.[1];
  return max === undefined ? -Infinity : Number(max);
}

/** Loudest sample (dBFS) of the whole file. */
async function peakOf(file: string): Promise<number> {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostdin", "-i", file, "-af", "volumedetect", "-f", "null", "-"]);
  return Number(/max_volume: (-?[\d.]+) dB/.exec(stderr)?.[1] ?? Number.NaN);
}

// The loud end (p99 of the level track) of Anna's microphone is about -13 dBFS and of Bartek's about -58: 45 dB under, like the real
// project where one guest's microphone was recorded that far down. Without a lift he is 45 dB under her in the mix, i.e. not heard.
/** Speech engine stand-in that measures what it is given: the loudest sample (dBFS) of every chunk file, by track id. */
class MeasuringEngine implements AsrEngine {
  readonly id = "measuring";
  readonly model = "measuring-1";
  readonly peaks = new Map<string, number[]>();
  async open(): Promise<AsrSession> {
    return { transcribe: (files) => this.transcribe(files), detectLanguage: async () => "en", close: async () => undefined };
  }
  private async transcribe(files: string[]): Promise<AsrWord[][]> {
    for (const file of files) {
      const id = path.basename(file).replace(/-\d+\.wav$/, "");
      this.peaks.set(id, [...(this.peaks.get(id) ?? []), await peakOf(file)]);
    }
    return files.map(() => [{ w: "Hello.", s: 0.2, e: 0.5 }]);
  }
}

describe.runIf(hasFfmpeg())("a microphone recorded about 45 dB under the other one", () => {
  const engine = new MeasuringEngine();
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" }, engine);
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: server.dir,
      durationSec: 12,
      eventsMs: [2000, 5000, 8000],
      cameraSize: "640x360",
      cameraFps: 30,
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, gainDb: 8 },
        { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, gainDb: -37 },
      ],
    });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
  }, 180_000);

  afterAll(async () => {
    await server.close();
  });

  it("is lifted for the scene planner, so its owner counts as speaking", async () => {
    const project = await server.app.post.store.require(SID);
    const tracks = await activityTracks(project, server.app.post.store.dir(SID));
    const [camera, card] = tracks.map((track) => referenceDb(track.levels));
    expect(camera).not.toBeNull();
    expect(Math.abs((card ?? -100) - (camera ?? 0))).toBeLessThan(4);
  });

  it("is really 45 dB under in its own track (the premise of the fixture)", async () => {
    const project = await server.app.post.store.require(SID);
    const dir = server.app.post.store.dir(SID);
    const references = await Promise.all(
      project.sources.flatMap((source) => (source.audio ? [source.audio.levels] : [])).map(async (file) => {
        const bytes = await readFile(path.join(dir, file));
        return referenceDb(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      }),
    );
    const [anna, bartek] = references;
    expect(anna).toBeGreaterThan(-16);
    expect(bartek).toBeLessThan(-54);
    expect(bartek).toBeGreaterThan(-62);
  });

  it("is audible in the preview mix and in the export", async () => {
    const mix = path.join(server.dir, "post", SID, "proxies", "mix.m4a");
    const annaInMix = await peakNear(mix, ANNA_HZ);
    const bartekInMix = await peakNear(mix, BARTEK_HZ);
    // the lift is measured in the preview mix itself: within 6 dB of Anna and nowhere near his own -58 dBFS
    expect(bartekInMix).toBeGreaterThan(annaInMix - 6);
    expect(bartekInMix).toBeGreaterThan(-30);
    await api(server, "POST", url("/jobs"), { token, json: { kind: "render", params: { preset: "audio-mp3" } } });
    await server.app.post.idle();
    const list = ((await api(server, "GET", url("/exports"), { token })).body as { exports: { preset: string; file: string }[] }).exports;
    const file = path.join(server.dir, "post", SID, list.find((item) => item.preset === "audio-mp3")?.file ?? "");
    expect(await peakNear(file, BARTEK_HZ)).toBeGreaterThan((await peakNear(file, ANNA_HZ)) - 6);
  }, 240_000);

  it("is lifted for the speech engine too (modestly: the engine copes with a quiet voice)", async () => {
    await api(server, "POST", url("/jobs"), { token, json: { kind: "transcribe", params: { lang: "en" } } });
    await server.app.post.idle();
    const project = await server.app.post.store.require(SID);
    const dir = server.app.post.store.dir(SID);
    const tracks = project.sources.filter((source) => source.kind === "audio");
    const bartek = tracks[1];
    if (!bartek?.audio) throw new Error("no track");
    const fromEngine = Math.max(...(engine.peaks.get(bartek.id) ?? [Number.NEGATIVE_INFINITY]));
    const raw = await peakOf(path.join(dir, bartek.audio.file));
    expect(fromEngine - raw).toBeGreaterThan(15); // lifted by the engine's 20 dB
    expect(fromEngine - raw).toBeLessThan(25); // and not by the 45 dB of the mix
  }, 240_000);

  it("a preview mix made before the lift is reported as stale and rebuilt by preparing the recordings again", async () => {
    const dir = path.join(server.dir, "post", SID);
    const project = await server.app.post.store.require(SID);
    const mix = path.join(dir, "proxies", "mix.m4a");
    const state = async () => (await api(server, "GET", url(""), { token })).body as { mixStale: boolean };
    expect((await state()).mixStale).toBe(false);
    // what an older version made: the tracks summed as they are, and no record of what the mix was made from
    const inputs = project.sources.flatMap((source) => (source.audio ? ["-i", path.join(dir, source.audio.file)] : []));
    await run("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...inputs, "-filter_complex", "amix=inputs=2:normalize=0,alimiter=limit=0.95[out]", "-map", "[out]", "-c:a", "aac", mix]);
    await rm(path.join(dir, "proxies", "mix.sources"));
    expect(await peakNear(mix, BARTEK_HZ)).toBeLessThan((await peakNear(mix, ANNA_HZ)) - 12); // the band filter leaks some of her tone, so the unlifted voice reads far above its true -45 dB
    expect((await state()).mixStale).toBe(true);
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
    expect((await state()).mixStale).toBe(false);
    expect(await peakNear(mix, BARTEK_HZ)).toBeGreaterThan((await peakNear(mix, ANNA_HZ)) - 6);
  }, 240_000);
});

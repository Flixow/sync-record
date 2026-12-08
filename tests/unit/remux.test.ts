import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { remuxTrack } from "../../src/server/remux.js";
import { probeMedia } from "../../src/server/post/projects.js";
import { videoProxyFilter } from "../../src/server/post/conform.js";
import { LocalStorage } from "../../src/server/storage/local.js";
import { hasFfmpeg } from "./helpers.js";

describe.runIf(hasFfmpeg())("remux of a recorded video track", () => {
  const run = promisify(execFile);
  let dir: string;
  let storage: LocalStorage;
  const options = { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" };
  const SLOW_MS = 120_000; // software encoding on a shared runner

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "remux-video-"));
    storage = new LocalStorage(path.join(dir, "storage"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** What MediaRecorder hands over: a live stream (no duration, no cues) that the client uploads in uneven pieces. */
  async function recordInParts(name: string, codec: string[], container: "matroska" | "webm"): Promise<string[]> {
    const file = path.join(dir, `${name}.rec`);
    await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-t", "6", ...codec, "-live", "1", "-f", container, file]);
    const media = await readFile(file);
    const cuts = [0, 40_001, 40_001 + 90_007, media.length];
    const keys: string[] = [];
    for (let i = 0; i < cuts.length - 1; i += 1) {
      const key = `parts/${name}/${String(cuts[i]).padStart(12, "0")}`;
      await storage.put(key, media.subarray(cuts[i], cuts[i + 1]));
      keys.push(key);
    }
    return keys;
  }

  it("remuxes H.264 in Matroska parts into a seekable .mkv that probes and decodes into the conform proxy", async () => {
    const keys = await recordInParts("h264", ["-c:v", "libx264", "-preset", "ultrafast", "-g", "30"], "matroska");
    const result = await remuxTrack(storage, keys, "session/s/p/camera.mkv", options);
    expect(result.durationSec).toBeGreaterThan(5.5);
    expect(result.durationSec).toBeLessThan(6.5);

    const stored = storage.localPath("session/s/p/camera.mkv");
    const probe = await probeMedia("ffprobe", stored);
    expect(probe).toMatchObject({ hasVideo: true, hasAudio: false, width: 1280, height: 720 });
    expect(probe.durationSec).toBeCloseTo(result.durationSec ?? 0, 2);
    const { stdout: codec } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", stored]);
    expect(codec.trim()).toBe("h264"); // copied, not re-encoded

    // the conform video proxy command, on the stored file
    const proxy = path.join(dir, "proxy.mp4");
    await run("ffmpeg", ["-v", "error", "-y", "-i", stored, "-map", "0:v:0", "-an", "-vf", videoProxyFilter({ rate: 1, offsetMs: 0 }, 30), "-c:v", "libx264", "-preset", "ultrafast", "-f", "mp4", proxy]);
    const { stdout } = await run("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", proxy]);
    expect(Number(stdout.trim())).toBeGreaterThan(170); // 6 s at 30 fps
  }, SLOW_MS);

  it("gives Chrome's H.264 frames their real length, so the file ends where its last frame does (FFmpeg reads them as 1 ms)", async () => {
    // 1.5 s of Chrome 156's fake camera (a test pattern) recorded as video/x-matroska;codecs=avc1: the last frame starts at 1.497 s,
    // frames are ~67 ms apart. Named .matroska because recordings (*.mkv) are kept out of the repository.
    const media = await readFile(path.resolve("tests/fixtures/chrome-h264-camera.matroska"));
    const key = "parts/chrome-h264/000000000000";
    await storage.put(key, media);
    const result = await remuxTrack(storage, [key], "session/s/p/camera-3.mkv", options);
    const stored = storage.localPath("session/s/p/camera-3.mkv");
    const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", stored]);
    const packets = stdout.trim().split("\n").map((line) => line.split(",").map(Number));
    const [lastPts = 0, lastDuration = 0] = packets.at(-1) ?? [];
    const [previousPts = 0] = packets.at(-2) ?? [];
    expect(lastDuration).toBeCloseTo(lastPts - previousPts, 3);
    expect(result.durationSec).toBeCloseTo(lastPts + lastDuration, 2);
  }, SLOW_MS);

  it("remuxes VP8 WebM parts into a .webm", async () => {
    const keys = await recordInParts("vp8", ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "1M"], "webm");
    const result = await remuxTrack(storage, keys, "session/s/p/camera-2.webm", options);
    expect(result.durationSec).toBeGreaterThan(5.5);
    const probe = await probeMedia("ffprobe", storage.localPath("session/s/p/camera-2.webm"));
    expect(probe).toMatchObject({ hasVideo: true, width: 1280, height: 720 });
    const head = (await readFile(storage.localPath("session/s/p/camera-2.webm"))).subarray(0, 4).toString("hex");
    expect(head).toBe("1a45dfa3");
  }, SLOW_MS);
});

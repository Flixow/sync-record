// A real render with input seeking (S8): a synthetic two-person episode with a barcode of the media frame number in every picture and a tone burst
// every 11 s. A short from late in the episode, and a compilation in windows, must show the source frames and play the tones where the
// recording has them, and ffmpeg must be given `-ss` before every `-i`. An ffmpeg wrapper records the arguments and the graph of every call.

import { chmod, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { audioOnsets, barcodeFrames, barcodeJumps, probeDuration } from "../support/measure.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";

const SID = "seek-real-0001";
const DURATION = 100;
const EVENTS = [3000, 14_000, 25_000, 36_000, 47_000, 58_000, 69_000, 80_000, 91_000];
const FRAME_MS = 1000 / 30;

describe.runIf(hasFfmpeg())("a render that reads its inputs from the place of the short", () => {
  let server: TestServer;
  let token: string;
  let capture: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const post = (route: string, json: unknown) => api(server, "POST", url(route), { token, json });
  const dir = () => `${server.dir}/post/${SID}`;

  beforeAll(async () => {
    capture = await mkdtemp(path.join(os.tmpdir(), "seek-capture-"));
    const wrapper = path.join(capture, "ffmpeg-wrapper.sh");
    // records the arguments of every call that has a filter script, copies the script and the caption files, then runs the real ffmpeg
    await writeFile(wrapper, `#!/bin/bash
n=$(ls "${capture}" | grep -c '^call-')
for ((i=1;i<=$#;i++)); do
  if [ "\${!i}" = "-filter_complex_script" ]; then
    j=$((i+1)); script="\${!j}"
    printf '%s\\n' "$@" > "${capture}/call-$n.args"
    cp "$script" "${capture}/call-$n.graph"
    cp "$(dirname "$script")"/*.ass "${capture}/call-$n.ass" 2>/dev/null
  fi
done
exec "${process.env.SEEK_REAL_FFMPEG ?? "ffmpeg"}" "$@"
`);
    await chmod(wrapper, 0o755);
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all", FFMPEG_PATH: wrapper });
    await makeSyntheticSession({
      sessionId: SID, storageDir: server.dir, durationSec: DURATION, eventsMs: EVENTS, cameraSize: "1280x720", cameraFps: 30, cameraPicture: "barcode",
      participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }, { name: "Bartek", startOffsetMs: 300, audioPpm: 40, clientClockPpm: 0, camera: false }],
    });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await post("/jobs", { kind: "conform" });
    await server.app.post.idle();
    const words = [["late", 70_300, 70_700], ["signal", 70_800, 71_300], ["end", 80_300, 80_700]].map(([text, s, e]) => ({ t: text as string, s: s as number, e: e as number, src: "p1-anna-audio", pid: "p1-anna" }));
    await writeFile(path.join(dir(), "transcript.json"), JSON.stringify({ schemaVersion: 1, lang: "en", engine: "test", model: "test", createdAtMs: 0, speakers: [{ pid: "p1-anna", name: "Anna" }], words, bleedDropped: 0, stats: { engineWallSec: 0, speechSec: 0, audioSec: 0 } }));
  }, 240_000);

  afterAll(async () => {
    await server.close();
  });

  const exportsOf = async () => ((await api(server, "GET", url("/exports"), { token })).body as { exports: { id: string; file: string; durationMs: number }[] }).exports;
  const callsBefore = async () => (await readdir(capture)).filter((name) => name.endsWith(".graph")).length;
  async function render(params: Record<string, unknown>): Promise<{ file: string; durationMs: number; calls: { args: string[]; graph: string; ass: string | null }[] }> {
    const before = (await exportsOf()).map((item) => item.id);
    const seen = await callsBefore();
    const queued = await post("/jobs", { kind: "render", params: { preset: "youtube-1080p30", ...params } });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    await server.app.post.idle();
    const jobs = ((await api(server, "GET", url("/jobs"), { token })).body as { jobs: { id: string; status: string; error?: string }[] }).jobs;
    const job = jobs.find((item) => item.id === (queued.body as { id: string }).id);
    expect(job?.status, job?.error).toBe("done");
    const record = (await exportsOf()).find((item) => !before.includes(item.id)) as { file: string; durationMs: number };
    const names = (await readdir(capture)).filter((name) => name.endsWith(".graph")).sort((a, b) => Number(/call-(\d+)/.exec(a)?.[1]) - Number(/call-(\d+)/.exec(b)?.[1])).slice(seen);
    const calls = await Promise.all(names.map(async (name) => {
      const base = path.join(capture, name.replace(/\.graph$/, ""));
      return { args: (await readFile(`${base}.args`, "utf8")).split("\n"), graph: await readFile(`${base}.graph`, "utf8"), ass: await readFile(`${base}.ass`, "utf8").catch(() => null) };
    }));
    return { file: `${dir()}/${record.file}`, durationMs: record.durationMs, calls };
  }

  /** `-ss <value>` right before an input of `args`, as values in order. */
  const seeks = (args: string[]): string[] => args.flatMap((arg, i) => (arg === "-ss" && args.slice(i + 1, i + 8).includes("-i") ? [args[i + 1] as string] : []));

  it("renders a short from the end of the episode with the source frames and the tones where the recording has them", async () => {
    const { file, durationMs, calls } = await render({ range: { s: 70_000, e: 82_000 }, clip: "clip-seek-end" });
    expect(Math.abs(durationMs - 12_000)).toBeLessThanOrEqual(FRAME_MS + 1);
    // the picture: consecutive source frames from 70 s on, no jump, none repeated, the first one the right one
    const codes = await barcodeFrames(file, 1.5);
    expect(barcodeJumps(codes)).toEqual([]);
    expect(Math.abs((codes[0] as number) - 2100)).toBeLessThanOrEqual(2);
    expect(Math.abs((codes[codes.length - 1] as number) - 2460)).toBeLessThanOrEqual(3);
    // the sound: the tone at 80 s is 10 s into the short, with the picture of the same instant
    const tones = await audioOnsets(file);
    expect(tones).toHaveLength(1);
    expect(Math.abs((tones[0] as number) - 10_000)).toBeLessThanOrEqual(FRAME_MS + 40);
    // the loudness pass and the encode both open every input at the short
    expect(calls.length).toBe(2);
    // (the loudness pass has the two tracks, the encode the tracks and the camera)
    [2, 3].forEach((inputs, index) => {
      const found = seeks((calls[index] as { args: string[] }).args);
      expect(found).toHaveLength(inputs);
      expect(new Set(found.map((value) => Math.round(Number(value))))).toEqual(new Set([70]));
    });
    expect(calls[1]?.graph).toContain("start_time=0");
    expect(calls[1]?.graph).toContain("atrim=start=0.000000:end=12.000000");
    expect(calls[1]?.graph).not.toContain("70.");
  }, 240_000);

  it("keeps the captions, the hook and the sidecars on the program timeline and reads the options of a short", async () => {
    const { file, calls } = await render({ range: { s: 70_000, e: 82_000 }, clip: "clip-seek-captions", captions: { style: "pop", position: "top", highlight: "#12ABEF" }, effects: { hook: "Listen to this", hookMs: 3000, progressBar: true, accent: "#12ABEF", audioFade: true } });
    const ass = calls[1]?.ass ?? "";
    // the words 0.3 s into the short (70.3 s in the episode) and the hook for 3 s, both on the program timeline
    expect(ass).toMatch(/Dialogue: 1,0:00:00\.00,0:00:03\.00,Hook/u);
    expect(ass).toMatch(/Dialogue: 0,0:00:00\.\d\d,[^,]*,pop,,0,0,0,,\{\\an8\\pos\(/u);
    expect(ass).toContain("&H00EFAB12");
    const srt = await readFile(file.replace(/\.mp4$/, ".srt"), "utf8");
    expect(srt).toMatch(/00:00:00,300 --> /u);
    expect(srt).toMatch(/00:00:10,300 --> 00:00:10,700\s+end/u);
    // the bar and the fade in the graph
    expect(calls[1]?.graph).toContain("color=c=0x12ABEF:");
    expect(calls[1]?.graph).toContain("afade=t=in:st=0:d=0.250000,afade=t=out:st=11.750000:d=0.250000");
    expect(calls[0]?.graph).toContain("afade=t=in:st=0:d=0.250000,afade=t=out:st=11.750000:d=0.250000");
    expect(Math.abs((await probeDuration(file)) - 12)).toBeLessThanOrEqual(0.1);
  }, 240_000);

  it("renders a compilation from windows: each camera and track opened once per window, the excerpts in order with crossfades", async () => {
    const segments = [{ s: 30_000, e: 36_000 }, { s: 38_000, e: 44_000 }, { s: 86_000, e: 92_000 }];
    const { file, durationMs, calls } = await render({ segments, clip: "clip-seek-windows", effects: { transitions: "crossfade" } });
    // three excerpts of 6 s, two overlaps of 9 frames
    expect(Math.abs(durationMs - (18_000 - 2 * 300))).toBeLessThanOrEqual(FRAME_MS + 1);
    // two windows (30-44 s, 86-92 s): two tracks each in the loudness pass, and a camera more in the encode, every input with its own -ss
    expect(seeks((calls[0] as { args: string[] }).args)).toHaveLength(4);
    expect(seeks((calls[1] as { args: string[] }).args)).toHaveLength(6);
    expect(new Set(seeks(calls[1]?.args ?? []).map((value) => Math.round(Number(value))))).toEqual(new Set([30, 86]));
    const codes = await barcodeFrames(file, 1.5);
    const jumps = barcodeJumps(codes);
    // the join of the first two excerpts is a crossfade, not a jump; the jump to 86 s is the only one the barcode shows
    expect(jumps.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs((codes[0] as number) - 900)).toBeLessThanOrEqual(2);
    expect(Math.abs((codes[codes.length - 1] as number) - Math.round(92_000 / FRAME_MS))).toBeLessThanOrEqual(4);
    // the one tone inside the excerpts is the one at 91 s: 5 s into the last excerpt, which starts at 6 + 6 - 2 * 0.3 s
    const tones = await audioOnsets(file);
    expect(tones).toHaveLength(1);
    expect(Math.abs((tones[0] as number) - 16_400)).toBeLessThanOrEqual(FRAME_MS + 60);
  }, 300_000);

  it("gives a short from the start of the episode the same arguments as before: no -ss, one input per file", async () => {
    const { calls } = await render({ range: { s: 1000, e: 7000 }, clip: "clip-seek-start" });
    for (const call of calls) expect(seeks(call.args)).toEqual([]);
    expect(calls[1]?.graph).not.toContain("start_time=0");
  }, 240_000);
});

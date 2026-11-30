import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectFile } from "../../src/shared/project.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const run = promisify(execFile);
const SID = "mic-segments-fixture-0001";
const ANNA_HZ = 900;

/** Loudest sample (dBFS) of one tone in a stretch of a file. */
async function toneLevel(file: string, hz: number, fromSec: number, lengthSec: number): Promise<number> {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostdin", "-ss", String(fromSec), "-t", String(lengthSec), "-i", file, "-af", `bandpass=f=${hz}:width_type=h:w=30,volumedetect`, "-f", "null", "-"]);
  const max = /max_volume: (-?[\d.]+) dB/.exec(stderr)?.[1];
  return max === undefined ? -Infinity : Number(max);
}

describe.runIf(hasFfmpeg())("a take whose microphone was recorded in two segments, with a gap", () => {
  let server: TestServer;
  let project: ProjectFile;
  let token: string;

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" });
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: server.dir,
      durationSec: 14,
      eventsMs: [2000],
      cameraSize: "320x180",
      cameraFps: 30,
      participants: [
        // Anna's microphone: 0 s to 6 s, lost, recorded again from 10 s to 14 s. Her camera runs through the gap.
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true, audioSegments: [{ startMs: 0, durationSec: 6 }, { startMs: 10_000, durationSec: 4 }] },
        { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false },
      ],
    });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", `/api/sessions/${SID}/project`, { token });
    await api(server, "POST", `/api/sessions/${SID}/project/jobs`, { token, json: { kind: "conform" } });
    await server.app.post.idle();
    project = await server.app.post.store.require(SID);
  }, 180_000);

  afterAll(async () => {
    await server.close();
  });

  it("places each segment where it was recorded: the gap keeps its true length", () => {
    const segments = project.sources.filter((source) => source.participantId === "p1-anna" && source.kind === "audio").sort((a, b) => a.segment - b.segment);
    expect(segments.map((source) => source.segment)).toEqual([1, 2]);
    expect(segments[0]?.offsetMs).toBeCloseTo(0, -1);
    expect(segments[1]?.offsetMs).toBeCloseTo(10_000, -1);
    expect((segments[1]?.offsetMs ?? 0) - ((segments[0]?.offsetMs ?? 0) + (segments[0]?.timelineDurationMs ?? 0))).toBeGreaterThan(3900); // 4 s without her microphone
    expect(project.durationMs).toBeGreaterThan(13_900);
  });

  it("has her voice before and after the gap in the preview mix, and none in it", async () => {
    const mix = path.join(server.app.post.store.dir(SID), project.mixProxy ?? "");
    expect(await toneLevel(mix, ANNA_HZ, 1, 4)).toBeGreaterThan(-25);
    expect(await toneLevel(mix, ANNA_HZ, 6.8, 2.4)).toBeLessThan(-55);
    expect(await toneLevel(mix, ANNA_HZ, 10.6, 3)).toBeGreaterThan(-25);
  });
});

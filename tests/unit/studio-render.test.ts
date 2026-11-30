import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectSource } from "../../src/shared/project.js";
import type { Scene } from "../../src/shared/scenes.js";
import type { StudioSegment } from "../../src/shared/studio-scene.js";
import { layoutVideoGraph } from "../../src/server/post/render-layout.js";
import { hasFfmpeg } from "./helpers.js";

const run = promisify(execFile);
const FPS = 30;
const TOTAL_MS = 6000;

function source(patch: Partial<ProjectSource> & Pick<ProjectSource, "id" | "kind">): ProjectSource {
  return {
    participantId: "anna",
    participantName: "Anna",
    segment: 1,
    sourceKey: `k/${patch.id}`,
    offsetMs: 0,
    mediaDurationSec: 6,
    rate: 1,
    driftPpm: 0,
    driftApplied: false,
    driftNote: null,
    timelineDurationMs: 6000,
    hasAudio: false,
    hasVideo: true,
    width: 640,
    height: 360,
    audio: null,
    video: null,
    ...patch,
  };
}

const camera = source({ id: "cam", kind: "camera" });
const segment = (id: string, offsetMs: number, durationMs: number): StudioSegment =>
  source({ id, kind: "studio", offsetMs, timelineDurationMs: durationMs, mediaDurationSec: durationMs / 1000, width: 1280, height: 720, studio: { id: "loft", seat: 0, cameraId: "cam" } }) as StudioSegment;

const scene = (look: Scene["look"]): Scene => ({ s: 0, e: TOTAL_MS, layout: "solo", sources: ["cam"], ...(look === undefined ? {} : { look }) });
const graphOf = (scenes: Scene[], studio: { source: StudioSegment; input: number }[] | undefined) =>
  layoutVideoGraph({ inputs: [{ source: camera, input: 0 }], ...(studio ? { studio } : {}), canvas: { width: 1280, height: 720 }, fps: FPS, scenes, kept: [{ s: 0, e: TOTAL_MS }], totalMs: TOTAL_MS, background: { kind: "color", color: "#000000" } }).graph;

describe("the export plan of the studio look", () => {
  const two = [{ source: segment("s1", 1000, 2000), input: 1 }, { source: segment("s2", 4000, 1500), input: 2 }];

  it("lays each studio segment over the camera exactly while its window lasts, one overlay per segment", () => {
    const graph = graphOf([scene("studio")], two);
    expect(graph.match(/overlay=eof_action=pass:repeatlast=0:enable='between\(t,/g)).toHaveLength(2);
    expect(graph).toContain("[1:v]");
    expect(graph).toContain("[2:v]");
    // the camera is the layer underneath: it is read once, cropped to the shape of the studio picture
    expect(graph.match(/\[0:v\]/g)).toHaveLength(1);
    expect(graph).toContain("crop=1280:720");
  });

  it("does not open a studio file for a plain scene or a project without studio recordings", () => {
    const plain = graphOf([scene("plain")], two);
    expect(plain).not.toContain("[1:v]");
    expect(plain).not.toContain("overlay=eof_action=pass:repeatlast=0:enable");
    const none = graphOf([scene(undefined)], undefined);
    expect(none).not.toContain("between(t,");
    // a scene that asks for the studio where no studio file exists draws the raw camera
    expect(graphOf([scene("studio")], undefined)).not.toContain("between(t,");
  });

  it("reads the camera once for a plain and a studio fragment of the same episode, by splitting its input", () => {
    const graph = graphOf([{ ...scene("plain"), e: 3000 }, { ...scene("studio"), s: 3000 }], two);
    expect(graph).toContain("[0:v]split=2");
    expect(graph.match(/\[0:v\]/g)).toHaveLength(1);
  });
});

describe.runIf(hasFfmpeg())("the export plan runs as a filter graph", () => {
  let dir: string;
  const files: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-render-"));
    const make = async (name: string, size: string, color: string, seconds: number, fps: number): Promise<string> => {
      const file = path.join(dir, name);
      await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=${size}:r=${fps}:d=${seconds}`, "-c:v", "libvpx", "-g", "10", "-y", file]);
      return file;
    };
    // a camera of 6 s, a studio segment at 1 s (11 fps, a variable-rate recording sampled at a low rate) and one at 4 s
    files.push(await make("cam.webm", "640x360", "red", 6, 30), await make("s1.webm", "1280x720", "blue", 2, 11), await make("s2.webm", "1280x720", "green", 1.5, 30));
  }, 60_000);

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("gives the same program length as the plain look, with the studio files placed on the camera's clock", async () => {
    const lengthOf = async (scenes: Scene[], studio: { source: StudioSegment; input: number }[] | undefined): Promise<number> => {
      const graph = graphOf(scenes, studio);
      const inputs = [files[0]!, ...(studio ? [files[1]!, files[2]!] : [])];
      const { stdout } = await run("ffmpeg", [...inputs.flatMap((file) => ["-i", file]), "-filter_complex", graph, "-map", "[vout]", "-f", "null", "-"], { maxBuffer: 1 << 26 }).then(
        (result) => ({ stdout: result.stderr }),
      );
      const frames = /frame=\s*(\d+)/g;
      let last = 0;
      for (const match of stdout.matchAll(frames)) last = Number(match[1]);
      return last;
    };
    const studio = [{ source: segment("s1", 1000, 2000), input: 1 }, { source: segment("s2", 4000, 1500), input: 2 }];
    const plainFrames = await lengthOf([scene("plain")], undefined);
    const studioFrames = await lengthOf([scene("studio")], studio);
    expect(plainFrames).toBe((TOTAL_MS / 1000) * FPS);
    expect(studioFrames).toBe(plainFrames);
  }, 120_000);
});

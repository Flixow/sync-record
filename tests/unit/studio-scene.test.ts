import { describe, expect, it } from "vitest";
import type { ProjectSource } from "../../src/shared/project.js";
import { cameraOfSegment, hasStudio, lookNotices, lookSpans, segmentsOfCamera, shownCameraIds, studioOffsetMs, studioWindow } from "../../src/shared/studio-scene.js";

const FPS = 30;
const frame = 1000 / FPS;

function source(patch: Partial<ProjectSource> & Pick<ProjectSource, "id" | "kind">): ProjectSource {
  return {
    participantId: "anna",
    participantName: "Anna",
    segment: 1,
    sourceKey: `k/${patch.id}`,
    offsetMs: 0,
    mediaDurationSec: 60,
    rate: 1,
    driftPpm: 0,
    driftApplied: false,
    driftNote: null,
    timelineDurationMs: 60_000,
    hasAudio: false,
    hasVideo: true,
    width: 640,
    height: 480,
    audio: null,
    video: null,
    ...patch,
  };
}

const camera = (patch: Partial<ProjectSource> = {}): ProjectSource => source({ id: "cam-anna", kind: "camera", ...patch });
const studio = (id: string, offsetMs: number, durationMs: number, cameraId: string | null = "cam-anna", patch: Partial<ProjectSource> = {}): ProjectSource =>
  source({ id, kind: "studio", offsetMs, timelineDurationMs: durationMs, width: 1280, height: 720, studio: { id: "loft", seat: 2, cameraId }, ...patch });

describe("the window a studio segment is shown in", () => {
  it("takes one frame off each end so the camera stands in for the least certain frames", () => {
    const window = studioWindow({ offsetMs: 1000, timelineDurationMs: 10_000 }, FPS);
    expect(window).not.toBeNull();
    expect(window!.s).toBeCloseTo(1000 + frame, 3);
    expect(window!.e).toBeCloseTo(11_000 - 2 * frame, 3);
  });

  it("starts on the next frame boundary when the segment starts between frames", () => {
    const window = studioWindow({ offsetMs: 1010, timelineDurationMs: 10_000 }, FPS);
    expect(window!.s / frame).toBeCloseTo(Math.round(window!.s / frame), 6);
    expect(window!.s).toBeGreaterThan(1010 + frame / 2);
  });

  it("gives nothing for a segment of a couple of frames", () => {
    expect(studioWindow({ offsetMs: 1000, timelineDurationMs: 2 * frame }, FPS)).toBeNull();
  });
});

describe("where a person is shown from the studio and where from the camera", () => {
  const cam = camera();

  it("shows the studio over one segment that starts late and the camera before it", () => {
    const spans = lookSpans(cam, [studio("s1", 12_000, 30_000)], { s: 0, e: 60_000 }, FPS);
    expect(spans.map((span) => span.via)).toEqual(["camera", "studio", "camera"]);
    expect(spans[0]).toMatchObject({ s: 0 });
    expect(spans[0]!.e).toBeCloseTo(12_000 + frame, 3);
    expect(spans[2]!.e).toBe(60_000);
  });

  it("follows several segments and leaves the camera in the gap between them (a studio step to off and back)", () => {
    const spans = lookSpans(cam, [studio("s1", 0, 20_000), studio("s2", 30_000, 30_000)], { s: 0, e: 60_000 }, FPS);
    expect(spans.map((span) => span.via)).toEqual(["camera", "studio", "camera", "studio", "camera"]);
    const gap = spans[2]!;
    expect(gap.s).toBeGreaterThan(19_900);
    expect(gap.e).toBeLessThan(30_100);
  });

  it("is the camera for the whole span when no segment is recorded", () => {
    expect(lookSpans(cam, [], { s: 5_000, e: 9_000 }, FPS)).toEqual([{ s: 5_000, e: 9_000, via: "camera" }]);
  });

  it("clips to what the camera recorded", () => {
    const short = camera({ offsetMs: 2_000, timelineDurationMs: 4_000 });
    expect(lookSpans(short, [], { s: 0, e: 60_000 }, FPS)).toEqual([{ s: 2_000, e: 6_000, via: "camera" }]);
    expect(lookSpans(short, [], { s: 7_000, e: 9_000 }, FPS)).toEqual([]);
  });

  it("covers the range without gaps or overlaps", () => {
    const spans = lookSpans(cam, [studio("s1", 1_000, 5_000), studio("s2", 6_000, 5_000), studio("s3", 20_000, 5_000)], { s: 0, e: 60_000 }, FPS);
    for (let index = 1; index < spans.length; index++) expect(spans[index]!.s).toBe(spans[index - 1]!.e);
    expect(spans[0]!.s).toBe(0);
    expect(spans[spans.length - 1]!.e).toBe(60_000);
  });
});

describe("which camera a studio segment belongs to", () => {
  const first = camera({ id: "cam-1", offsetMs: 0, timelineDurationMs: 20_000 });
  const second = camera({ id: "cam-2", offsetMs: 30_000, timelineDurationMs: 20_000 });
  const other = camera({ id: "cam-bob", participantId: "bob", offsetMs: 0, timelineDurationMs: 60_000 });

  it("is the camera of the same person recording with it for the longest time", () => {
    expect(cameraOfSegment({ participantId: "anna", offsetMs: 31_000, timelineDurationMs: 10_000 }, [first, second, other])).toBe("cam-2");
    expect(cameraOfSegment({ participantId: "anna", offsetMs: 1_000, timelineDurationMs: 10_000 }, [first, second, other])).toBe("cam-1");
  });

  it("is nothing when no camera of that person overlaps it, and never another person's camera", () => {
    expect(cameraOfSegment({ participantId: "anna", offsetMs: 22_000, timelineDurationMs: 5_000 }, [first, second, other])).toBeNull();
  });
});

describe("what the editor tells about a fragment", () => {
  const anna = camera();
  const bob = camera({ id: "cam-bob", participantId: "bob", participantName: "Bob" });

  it("names a person whose studio recording starts late, and not one the studio covers completely", () => {
    const sources = [anna, bob, studio("s-anna", 10_000, 50_000), studio("s-bob", 0, 60_000, "cam-bob", { participantId: "bob", participantName: "Bob" })];
    const notices = lookNotices(sources, ["cam-anna", "cam-bob"], { s: 0, e: 30_000 }, FPS);
    expect(notices.map((notice) => notice.name)).toEqual(["Anna"]);
    expect(notices[0]!.noStudio).toBe(false);
    expect(notices[0]!.cameraSpans[0]).toMatchObject({ s: 0 });
  });

  it("says a person has no studio at all when only some people had the studio", () => {
    const sources = [anna, bob, studio("s-anna", 0, 60_000)];
    const notices = lookNotices(sources, ["cam-anna", "cam-bob"], { s: 0, e: 30_000 }, FPS);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ name: "Bob", noStudio: true });
  });

  it("finds the studio segments of a camera and tells whether the project has any", () => {
    const sources = [anna, studio("s1", 0, 1000), studio("orphan", 0, 1000, null)];
    expect(segmentsOfCamera(sources, "cam-anna").map((segment) => segment.id)).toEqual(["s1"]);
    expect(hasStudio(sources)).toBe(true);
    expect(hasStudio([anna, studio("orphan", 0, 1000, null)])).toBe(false);
    expect(hasStudio([anna])).toBe(false);
  });
});

describe("which cameras a scene draws", () => {
  const sources = [camera({ id: "a" }), camera({ id: "b" }), camera({ id: "c" }), source({ id: "scr", kind: "screen" })];

  it("is what the layout holds: a solo scene draws one picture however many are listed", () => {
    expect(shownCameraIds({ layout: "solo", sources: ["b", "a", "c"] }, sources)).toEqual(["b"]);
    expect(shownCameraIds({ layout: "side-by-side", sources: ["b", "a", "c"] }, sources)).toEqual(["b", "a"]);
  });

  it("draws the first camera next to a shared screen, and the cameras as a grid when there is no screen", () => {
    expect(shownCameraIds({ layout: "screen-camera", sources: ["scr", "b", "a"] }, sources)).toEqual(["b"]);
    expect(shownCameraIds({ layout: "screen-camera", sources: ["b", "a", "c"] }, sources)).toEqual(["b", "a", "c"]);
  });
});

describe("where a studio segment starts on the timeline", () => {
  const camera = { offsetMs: 120, rate: 1 };

  it("follows the first frames when the client declared them, whatever the start event said", () => {
    expect(studioOffsetMs(camera, 880, 1100)).toBe(1000);
    expect(studioOffsetMs(camera, 880, 1180)).toBe(1000);
  });

  it("keeps the start event for a segment without a declared figure, and when the figure is far from it", () => {
    expect(studioOffsetMs(camera, undefined, 1100)).toBe(1100);
    expect(studioOffsetMs(camera, 60_000, 1100)).toBe(1100);
    expect(studioOffsetMs({ offsetMs: 120, rate: 0 }, 880, 1100)).toBe(1100);
  });

  it("puts a segment that starts late by the camera's clock: its figure is on the camera's clock and the camera file plays at its rate", () => {
    // 20 minutes into the take, on a camera whose clock runs 100 ppm fast against the client clock (rate 1.0001: 1 s of file is 1/1.0001 s of timeline)
    const drifting = { offsetMs: 300, rate: 1.0001 };
    const figure = 1_200_000 * 1.0001 + 40; // the studio file's first frame is this far into the camera file
    expect(studioOffsetMs(drifting, figure, 300 + 1_200_040)).toBeCloseTo(300 + 1_200_040, 2);
    // a figure that ignored the rate would be 120 ms out
    expect(Math.abs(studioOffsetMs(drifting, figure, 300 + 1_200_040) - (300 + figure))).toBeGreaterThan(100);
  });

  it("places two segments of one take by their own figures: the gap between them is the camera time between their first frames", () => {
    const first = studioOffsetMs(camera, 1180, 1300);
    const second = studioOffsetMs(camera, 2600, 2780);
    expect(second - first).toBe(2600 - 1180);
  });
});

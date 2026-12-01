import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueToken } from "../../src/server/tokens.js";
import type { Manifest } from "../../src/shared/protocol.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";

// A studio track is a recording of its own beside the camera (ADR 0001, D17, D18): the project places its segments on the timeline against the raw
// camera of the same take, and a session without studio tracks builds the project it always did.

describe.runIf(hasFfmpeg())("the post pipeline and studio tracks", () => {
  let server: TestServer;
  const token = (sid: string): string => issueToken(SECRET, { sid, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });

  interface Seg {
    person: number;
    file: string;
    /** Start, in ms after the start of the camera of the same person. */
    after: number;
    status?: "ok" | "receiving";
    seat?: number;
    /** What the client declared for the segment: how far into the camera file its first frame lies, ms (`StudioTrackInfo.cameraOffsetMs`). */
    cameraOffsetMs?: number;
  }

  async function fixture(sid: string, segments: Seg[] = [], people = 1): Promise<void> {
    await makeSyntheticSession({
      sessionId: sid,
      storageDir: server.dir,
      durationSec: 4,
      cameraSize: "320x180",
      cameraFps: 15,
      participants: Array.from({ length: people }, (_, index) => ({ name: index === 0 ? "Anna" : "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true })),
    });
    if (segments.length === 0) return;
    const dir = path.join(server.dir, "session", sid);
    const manifestFile = path.join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Manifest;
    for (const [index, segment] of segments.entries()) {
      const person = manifest.participants[segment.person]!;
      const camera = person.tracks.find((track) => track.kind === "camera")!;
      // the studio file of the test is a copy of the camera file: a real one is 1280 x 720, which only the sizes of the picture depend on
      await copyFile(path.join(dir, person.participantId, camera.file!), path.join(dir, person.participantId, segment.file));
      person.tracks.push({
        ...camera,
        trackId: `99999999-aaaa-bbbb-cccc-${String(person.tracks.length + index).padStart(12, "0")}`,
        kind: "studio",
        segment: person.tracks.filter((track) => track.kind === "studio").length + 1,
        file: segment.file,
        status: segment.status ?? "ok",
        startServerMsEstimated: camera.startServerMsEstimated + segment.after,
        studio: { id: "loft", seat: segment.seat ?? 1, ...(segment.cameraOffsetMs === undefined ? {} : { cameraOffsetMs: segment.cameraOffsetMs }) },
      });
    }
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2));
  }

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0" });
  }, 120_000);

  afterAll(async () => {
    await server.close();
  });

  const create = (sid: string) => api(server, "POST", `/api/sessions/${sid}/project`, { token: token(sid) });
  interface Made {
    durationMs: number;
    sources: { id: string; kind: string; participantId: string; offsetMs: number; timelineDurationMs: number; rate: number; hasAudio: boolean; studio?: { id: string; seat: number; cameraId: string | null } }[];
  }
  const projectOf = async (sid: string): Promise<Made> => ((await api(server, "GET", `/api/sessions/${sid}/project`, { token: token(sid) })).body as unknown as { project: Made }).project;

  it("builds a project from a session with no studio track exactly as before", async () => {
    const sid = "studio-project-without-001";
    await fixture(sid);
    expect([200, 201]).toContain((await create(sid)).status);
    const project = await projectOf(sid);
    expect(project.sources.map((source) => source.kind).sort()).toEqual(["audio", "camera"]);
    expect(project.sources.every((source) => source.studio === undefined)).toBe(true);
  });

  it("places a studio segment against the camera of the same take, with its studio, seat and camera", async () => {
    const sid = "studio-project-one-seg-01";
    await fixture(sid, [{ person: 0, file: "studio.webm", after: 1000, seat: 3 }]);
    expect([200, 201]).toContain((await create(sid)).status);
    const project = await projectOf(sid);
    const camera = project.sources.find((source) => source.kind === "camera")!;
    const studio = project.sources.find((source) => source.kind === "studio")!;
    expect(studio.offsetMs - camera.offsetMs).toBeCloseTo(1000, 0);
    expect(studio.hasAudio).toBe(false);
    expect(studio.studio).toEqual({ id: "loft", seat: 3, cameraId: camera.id });
    expect(studio.rate).toBe(camera.rate);
  });

  it("places a segment by where its first frame lies in the camera file when the client declared it, not by its start event", async () => {
    const sid = "studio-project-declared-01";
    // the start event says 1000 ms after the camera's, the first frames say 880: the studio recorder's start event came 120 ms after its first frame's capture
    await fixture(sid, [{ person: 0, file: "studio.webm", after: 1000, cameraOffsetMs: 880 }]);
    expect([200, 201]).toContain((await create(sid)).status);
    const project = await projectOf(sid);
    const camera = project.sources.find((source) => source.kind === "camera")!;
    const studio = project.sources.find((source) => source.kind === "studio")!;
    expect(studio.offsetMs - camera.offsetMs).toBeCloseTo(880, 0);
    expect(studio.studio).toMatchObject({ id: "loft", seat: 1, cameraId: camera.id });
  });

  it("places every segment of a take by its own first frame: one that starts late and a second after a seat change", async () => {
    const sid = "studio-project-declared-02";
    // the studio started 1.2 s into the take and the seat changed at 2.6 s: the second segment's start event is further from its content than the first's
    await fixture(sid, [{ person: 0, file: "studio.webm", after: 1300, cameraOffsetMs: 1180 }, { person: 0, file: "studio-2.webm", after: 2780, seat: 2, cameraOffsetMs: 2600 }], 2);
    expect([200, 201]).toContain((await create(sid)).status);
    const project = await projectOf(sid);
    const camera = project.sources.find((source) => source.kind === "camera" && source.participantId === project.sources.find((s) => s.kind === "studio")!.participantId)!;
    const studios = project.sources.filter((source) => source.kind === "studio").sort((a, b) => a.offsetMs - b.offsetMs);
    expect(studios.map((source) => Math.round(source.offsetMs - camera.offsetMs))).toEqual([1180, 2600]);
    expect(studios.every((source) => source.studio?.cameraId === camera.id)).toBe(true);
  });

  it("keeps a person without a declared figure on the start event, and ignores a figure that is far from it", async () => {
    const sid = "studio-project-declared-03";
    await fixture(sid, [{ person: 0, file: "studio.webm", after: 700 }, { person: 0, file: "studio-2.webm", after: 2200, seat: 2, cameraOffsetMs: 9000 }], 2);
    expect([200, 201]).toContain((await create(sid)).status);
    const project = await projectOf(sid);
    const camera = project.sources.find((source) => source.kind === "camera")!;
    const studios = project.sources.filter((source) => source.kind === "studio").sort((a, b) => a.offsetMs - b.offsetMs);
    expect(studios.map((source) => Math.round(source.offsetMs - camera.offsetMs))).toEqual([700, 2200]);
  });

  it("leaves the length of the episode to the camera and the microphone: a studio picture never makes it longer", async () => {
    const sid = "studio-project-length-01";
    await fixture(sid, [{ person: 0, file: "studio.webm", after: 1500 }]);
    const plainSid = "studio-project-length-02";
    await fixture(plainSid);
    await create(sid);
    await create(plainSid);
    expect((await projectOf(sid)).durationMs).toBeCloseTo((await projectOf(plainSid)).durationMs, 0);
  });

  it("keeps several segments of one person, each with its own place, and a person without any studio track plain", async () => {
    const sid = "studio-project-two-seg-01";
    await fixture(sid, [{ person: 0, file: "studio.webm", after: 200 }, { person: 0, file: "studio-2.webm", after: 2200, seat: 2 }], 2);
    expect([200, 201]).toContain((await create(sid)).status);
    const project = await projectOf(sid);
    const studios = project.sources.filter((source) => source.kind === "studio").sort((a, b) => a.offsetMs - b.offsetMs);
    expect(studios).toHaveLength(2);
    expect(studios[1]!.offsetMs - studios[0]!.offsetMs).toBeCloseTo(2000, 0);
    expect(new Set(studios.map((source) => source.studio?.cameraId)).size).toBe(1);
    expect(studios[1]!.studio?.seat).toBe(2);
    const bartek = project.sources.filter((source) => source.participantId !== studios[0]!.participantId);
    expect(bartek.some((source) => source.kind === "studio")).toBe(false);
  });

  it("waits for a studio track that is still arriving, like for any track, and builds the project when it is complete", async () => {
    const sid = "studio-project-pending-01";
    await fixture(sid, [{ person: 0, file: "studio.webm", after: 0, status: "receiving" }]);
    expect((await create(sid)).status).toBe(409);
    const manifestFile = path.join(server.dir, "session", sid, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Manifest;
    for (const track of manifest.participants[0]!.tracks) track.status = "ok";
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2));
    expect([200, 201]).toContain((await create(sid)).status);
    expect((await projectOf(sid)).sources.some((source) => source.kind === "studio")).toBe(true);
  });
});

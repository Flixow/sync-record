import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueToken } from "../../src/server/tokens.js";
import type { Manifest } from "../../src/shared/protocol.js";
import { makeSyntheticSession } from "../support/synthetic.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";

// A studio track is an addition (ADR 0001, D17): the project of a session is built from the raw tracks, whether the studio track is
// complete, still arriving or not there at all.

describe.runIf(hasFfmpeg())("the post pipeline and a studio track", () => {
  let server: TestServer;
  const withStudio = "studio-project-with-0001";
  const without = "studio-project-without-001";
  const token = (sid: string): string => issueToken(SECRET, { sid, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });

  async function fixture(sid: string): Promise<void> {
    await makeSyntheticSession({
      sessionId: sid,
      storageDir: server.dir,
      durationSec: 4,
      cameraSize: "320x180",
      cameraFps: 15,
      participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }],
    });
  }

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0" });
    await fixture(without);
    await fixture(withStudio);
    // The second session gets a studio track beside the camera: its file is a copy of the camera, and its status is still `receiving`.
    const dir = path.join(server.dir, "session", withStudio);
    const manifestFile = path.join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Manifest;
    const person = manifest.participants[0]!;
    const camera = person.tracks.find((track) => track.kind === "camera")!;
    await copyFile(path.join(dir, person.participantId, camera.file!), path.join(dir, person.participantId, "studio.webm"));
    person.tracks.push({ ...camera, trackId: "99999999-aaaa-bbbb-cccc-000000000001", kind: "studio", file: "studio.webm", status: "receiving", studio: { id: "loft", seat: 1 } });
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2));
  }, 120_000);

  afterAll(async () => {
    await server.close();
  });

  const create = (sid: string) => api(server, "POST", `/api/sessions/${sid}/project`, { token: token(sid) });
  const sourcesOf = async (sid: string): Promise<string[]> =>
    ((await api(server, "GET", `/api/sessions/${sid}/project`, { token: token(sid) })).body as unknown as { project: { sources: { kind: string }[] } }).project.sources.map((source) => source.kind).sort();

  it("builds a project from a session with no studio track, as before", async () => {
    expect([200, 201]).toContain((await create(without)).status);
    expect(await sourcesOf(without)).toEqual(["audio", "camera"]);
  });

  it("ignores a studio track that is still arriving: it neither holds the project back nor becomes a source", async () => {
    const answer = await create(withStudio);
    expect([200, 201], JSON.stringify(answer.body)).toContain(answer.status);
    expect(await sourcesOf(withStudio)).toEqual(["audio", "camera"]);
  });

  it("ignores a complete studio track too", async () => {
    const sid = "studio-project-complete-001";
    await fixture(sid);
    const dir = path.join(server.dir, "session", sid);
    const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")) as Manifest;
    const person = manifest.participants[0]!;
    const camera = person.tracks.find((track) => track.kind === "camera")!;
    await copyFile(path.join(dir, person.participantId, camera.file!), path.join(dir, person.participantId, "studio.webm"));
    person.tracks.push({ ...camera, trackId: "99999999-aaaa-bbbb-cccc-000000000002", kind: "studio", file: "studio.webm", status: "ok", studio: { id: "gallery", seat: 4 } });
    await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    expect([200, 201]).toContain((await create(sid)).status);
    expect(await sourcesOf(sid)).toEqual(["audio", "camera"]);
  });
});

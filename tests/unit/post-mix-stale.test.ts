import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const SID = "mix-stale-fixture-0001";

describe.runIf(hasFfmpeg())("the stale preview mix notice", () => {
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const stale = async () => ((await api(server, "GET", url(""), { token })).body as { mixStale: boolean }).mixStale;

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" });
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: server.dir,
      durationSec: 8,
      eventsMs: [2000, 5000],
      cameraSize: "640x360",
      cameraFps: 30,
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true },
        { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false },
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

  it("is not raised for microphones of the same level, also when the mix has no record or an older one", async () => {
    const project = await server.app.post.store.require(SID);
    const signature = path.join(server.dir, "post", SID, "proxies", "mix.sources");
    expect(await stale()).toBe(false);
    const files = project.sources.flatMap((source) => (source.audio ? [source.audio.file] : []));
    await writeFile(signature, files.join("\n")); // an older version recorded the files without boosts
    expect(await stale()).toBe(false);
  });

  it("is raised for a mix made under the earlier balance rule that lifted a track, which the rule now leaves alone", async () => {
    const project = await server.app.post.store.require(SID);
    const signature = path.join(server.dir, "post", SID, "proxies", "mix.sources");
    const files = project.sources.flatMap((source) => (source.audio ? [source.audio.file] : []));
    await writeFile(signature, files.map((file, index) => `${file} ${index === 0 ? 0 : 15}`).join("\n")); // no version line: made before the reference level skipped the padding
    expect(await stale()).toBe(true);
  });

  it("is raised when the mix was made from other tracks", async () => {
    const signature = path.join(server.dir, "post", SID, "proxies", "mix.sources");
    await writeFile(signature, "conformed/p1-anna-audio-0001.flac 0");
    expect(await stale()).toBe(true);
  });
});

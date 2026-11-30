import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMeasuredLufs } from "../../src/server/post/preview-loudness.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const run = promisify(execFile);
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

  it("is not raised for a mix made by the current recipe", async () => {
    expect(await stale()).toBe(false);
  });

  it("plays at about the target loudness, with the peaks under the limiter", async () => {
    const mix = path.join(server.dir, "post", SID, "proxies", "mix.m4a");
    const { stderr } = await run("ffmpeg", ["-nostdin", "-hide_banner", "-nostats", "-i", mix, "-af", "loudnorm=print_format=json", "-f", "null", "-"]).catch((error: { stderr: string }) => error);
    const measured = parseMeasuredLufs(stderr);
    expect(measured).toBeGreaterThan(-18.5);
    expect(measured).toBeLessThan(-13.5);
    const peak = Number(/"input_tp"\s*:\s*"([-\d.]+)"/.exec(stderr)?.[1]);
    expect(peak).toBeLessThan(0);
  });

  it("is raised for a mix made before the loudness target (the same tracks, a signature without the recipe line)", async () => {
    const project = await server.app.post.store.require(SID);
    const signature = path.join(server.dir, "post", SID, "proxies", "mix.sources");
    const current = await readFile(signature, "utf8");
    const files = project.sources.flatMap((source) => (source.audio ? [`${source.audio.file} 0`] : []));
    await writeFile(signature, files.join("\n"));
    expect(await stale()).toBe(true);
    await writeFile(signature, current);
    expect(await stale()).toBe(false);
  });

  it("is raised for a mix made under the earlier balance rule, with the same tracks and boosts", async () => {
    const signature = path.join(server.dir, "post", SID, "proxies", "mix.sources");
    const current = await readFile(signature, "utf8");
    expect(current.split("\n")[0]).toMatch(/ balance 2$/);
    await writeFile(signature, current.replace(" balance 2", "")); // the recipe line before the reference level skipped the padding
    expect(await stale()).toBe(true);
    await writeFile(signature, current);
    expect(await stale()).toBe(false);
  });

  it("is raised when the mix was made from other tracks", async () => {
    const signature = path.join(server.dir, "post", SID, "proxies", "mix.sources");
    await writeFile(signature, "conformed/p1-anna-audio-0001.flac 0");
    expect(await stale()).toBe(true);
  });
});

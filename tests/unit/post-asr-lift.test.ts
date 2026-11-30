import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AsrEngine, AsrSession, AsrWord } from "../../src/server/post/asr.js";
import { microphoneLevels } from "../../src/server/post/mic-levels.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const run = promisify(execFile);
const SID = "asr-lift-fixture-0001";

async function peakOf(file: string): Promise<number> {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostdin", "-i", file, "-af", "volumedetect", "-f", "null", "-"]);
  return Number(/max_volume: (-?[\d.]+) dB/.exec(stderr)?.[1] ?? Number.NaN);
}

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

const ffmpeg = (args: string[]) => run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);

describe.runIf(hasFfmpeg())("the speech engine's lift of a quiet microphone with a loud burst in it", () => {
  let server: TestServer;
  let token: string;
  const engine = new MeasuringEngine();
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;

  beforeAll(async () => {
    const work = await mkdtemp(path.join(tmpdir(), "syncrecord-asr-lift-"));
    // Anna speaks loudly at 2-5 s and 14-17 s. Bartek speaks at -50 dB at 8-11 s and 20-23 s, and knocks on the desk at 9 s
    // with a burst of 60 ms at -3 dB: lifted by a fixed boost and written as 16 bit it would be cut flat at full scale.
    await ffmpeg(["-f", "lavfi", "-i", "sine=f=440:r=48000:d=30", "-af", "volume=-12dB,volume=0:enable='1-(between(t,2,5)+between(t,14,17))'", path.join(work, "anna.wav")]);
    await ffmpeg(["-f", "lavfi", "-i", "sine=f=660:r=48000:d=30", "-af", "volume=-50dB:enable='between(t,8,9)+between(t,9.06,11)+between(t,20,23)',volume=-3dB:enable='between(t,9,9.06)',volume=0:enable='1-(between(t,8,11)+between(t,20,23))'", path.join(work, "bartek.wav")]);
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" }, engine);
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: server.dir,
      durationSec: 30,
      eventsMs: [],
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: path.join(work, "anna.wav") },
        { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: path.join(work, "bartek.wav") },
      ],
    });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
    await api(server, "POST", url("/jobs"), { token, json: { kind: "transcribe", params: { lang: "en" } } });
    await server.app.post.idle();
  }, 240_000);

  afterAll(async () => {
    await server.close();
  });

  it("is lifted modestly, and the burst is limited, not cut flat", async () => {
    const project = await server.app.post.store.require(SID);
    const dir = server.app.post.store.dir(SID);
    const bartek = project.sources.find((source) => source.participantName === "Bartek" && source.kind === "audio");
    if (!bartek?.audio) throw new Error("no track");
    expect(((await microphoneLevels(project, dir)).boosts.get(bartek.id) ?? 0)).toBeGreaterThan(20); // the mix lifts him by more than the engine gets
    const peaks = engine.peaks.get(bartek.id) ?? [];
    expect(peaks.length).toBeGreaterThan(0);
    const loudest = Math.max(...peaks);
    expect(loudest).toBeLessThan(-0.4); // 0.0 dBFS would be a hard clip
    expect(loudest).toBeGreaterThan(-3); // the burst is there, near the limit
    const quietest = Math.min(...peaks);
    expect(quietest).toBeGreaterThan(-45); // the speech itself is lifted (about -53 raw, 20 dB up)
  }, 120_000);
});

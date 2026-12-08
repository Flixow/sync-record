import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AsrEngine, AsrOptions, AsrSession, AsrWord } from "../../src/server/post/asr.js";
import { issueToken } from "../../src/server/tokens.js";
import type { JobRecord, ProjectFile } from "../../src/shared/project.js";
import type { PartialTranscript, TranscriptFile } from "../../src/shared/transcript.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const SID = "transcribe-parallel-0001";
const SECONDS = 360;

/** A 300 Hz tone at -20 dBFS in windows of 12 s starting at `first` and every `every` seconds: speech stand-in. */
function toneTrack(file: string, first: number, every: number): void {
  const windows: string[] = [];
  for (let at = first; at + 12 < SECONDS; at += every) windows.push(`between(t,${at},${at + 12})`);
  const enable = windows.join("+");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=f=300:r=16000:d=${SECONDS}`, "-af", `volume=-20dB:enable='${enable}',volume=0:enable='1-(${enable})'`, file]);
}

/** Stand-in engine that counts how many requests are in flight at once and can hold requests until the test lets them go. */
class GatedEngine implements AsrEngine {
  readonly id = "gated";
  readonly model = "gated-1";
  options: AsrOptions | null = null;
  inFlight = 0;
  maxInFlight = 0;
  requests = 0;
  languages: (string | null)[] = [];
  detected = 0;
  closed = false;
  /**
   * Batches that start at this chunk of their track or later wait for `release` (0: none). Chosen by the chunk, not by the order of the
   * requests: which batch is request 1, 2 or 3 depends on how fast its audio was cut, and holding the earliest batch in time rightly keeps
   * every later word out of the live list.
   */
  holdFromChunk = 0;
  release: () => void = () => undefined;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  /** The first request waits for the second: with two decoders both are in flight at once, whatever the load of the machine. */
  private meet: () => void = () => undefined;
  private readonly met = new Promise<void>((resolve) => {
    this.meet = resolve;
  });

  async open(_ctx: unknown, options: AsrOptions): Promise<AsrSession> {
    this.options = options;
    return {
      transcribe: async (files, lang): Promise<AsrWord[][]> => {
        const number = ++this.requests;
        this.languages.push(lang);
        this.inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        if (number === 2) this.meet();
        if (number <= 2) await this.met;
        const firstChunk = Number(/-(\d+)\.wav$/u.exec(files[0] ?? "")?.[1] ?? -1);
        if (this.holdFromChunk > 0 && firstChunk >= this.holdFromChunk) await this.gate;
        await new Promise((resolve) => setTimeout(resolve, 25));
        this.inFlight -= 1;
        return files.map((): AsrWord[] => [{ w: "Hello,", s: 0.2, e: 0.5 }, { w: "world.", s: 0.6, e: 1 }]);
      },
      detectLanguage: async () => {
        this.detected += 1;
        return "pl";
      },
      close: async () => {
        this.closed = true;
      },
    };
  }
}

describe.runIf(hasFfmpeg())("the transcript job with two decoders and a live transcript", () => {
  let server: TestServer;
  let token: string;
  const engine = new GatedEngine();
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;

  beforeAll(async () => {
    const work = mkdtempSync(path.join(tmpdir(), "syncrecord-parallel-"));
    toneTrack(path.join(work, "a.wav"), 10, 30);
    toneTrack(path.join(work, "b.wav"), 25, 30);
    server = await startServer({ POST_MIN_FREE_GB: "0", ASR_WORKERS: "2", POST_THREADS: "2" }, engine);
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: server.dir,
      durationSec: SECONDS,
      eventsMs: [],
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: path.join(work, "a.wav") },
        { name: "Bartek", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: path.join(work, "b.wav") },
      ],
    });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
  }, 120_000);

  afterAll(async () => {
    // a failed assertion must not leave the held request (and the job) blocking the server's close
    engine.release();
    await server.close();
  });

  it("shows what exists while the job runs, then drops it for the finished transcript", async () => {
    // each speaker's first batch (chunks 0 to 3) is decoded, the later ones wait
    engine.holdFromChunk = 4;
    const queued = await api(server, "POST", url("/jobs"), { token, json: { kind: "transcribe", params: { lang: "auto" } } });
    expect(queued.status).toBe(202);
    // the held batches keep the job open; the words of the first batches show up (cutting the chunks takes a while on a busy machine)
    let live: PartialTranscript | null = null;
    const deadline = Date.now() + 90_000;
    while (!live && Date.now() < deadline) {
      const answer = await api(server, "GET", url("/transcript/partial"), { token });
      if (answer.status === 200 && (answer.body as unknown as PartialTranscript).words.length >= 2) live = answer.body as unknown as PartialTranscript;
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(live, JSON.stringify({ jobs: server.app.post.jobs.list(SID).map((job) => ({ kind: job.kind, status: job.status, stage: job.stage, error: job.error })), requests: engine.requests })).not.toBeNull();
    const state = ((await api(server, "GET", url(""), { token })).body as { project: ProjectFile }).project;
    expect(state.transcript.status).toBe("running");
    expect(live?.progress.totalChunks).toBeGreaterThan(8);
    expect(live?.progress.doneChunks).toBeGreaterThan(0);
    expect(live?.progress.doneChunks).toBeLessThan(live?.progress.totalChunks ?? 0);
    expect(live?.progress.speakers.map((speaker) => speaker.pid).sort()).toEqual(["p1-anna", "p2-bartek"]);
    // the list of a run only grows and is in time order: a reader asks for the words after the ones it has
    expect(live?.run).toBe((queued.body as unknown as JobRecord).id);
    expect(live?.from).toBe(0);
    expect(live?.total).toBe(live?.words.length);
    expect(live?.words.every((word, index, all) => index === 0 || (all[index - 1]?.s ?? 0) <= word.s)).toBe(true);
    const tail: PartialTranscript = (await api(server, "GET", url(`/transcript/partial?since=${live?.total ?? 0}`), { token })).body as unknown as PartialTranscript;
    expect(tail.run).toBe(live?.run);
    expect(tail.from).toBe(live?.total);
    expect(tail.words).toHaveLength(tail.total - (live?.total ?? 0));
    const again: PartialTranscript = (await api(server, "GET", url("/transcript/partial?since=1"), { token })).body as unknown as PartialTranscript;
    expect(again.words[0]).toEqual(live?.words[1]);
    // the final transcript does not exist yet: exports have nothing to serve
    expect((await api(server, "GET", url("/transcript"), { token })).status).toBe(404);
    engine.release();
    await server.app.post.idle();
    expect((await api(server, "GET", url("/transcript/partial"), { token })).status).toBe(404);
    const done = (await api(server, "GET", url("/transcript"), { token })).body as unknown as TranscriptFile;
    expect(done.words.length).toBeGreaterThan(live?.words.length ?? Number.POSITIVE_INFINITY);
  }, 150_000);

  it("runs as many requests side by side as the plan has decoders, with the language found once", () => {
    expect(engine.options).toEqual({ threads: 2, workers: 2 });
    expect(engine.maxInFlight).toBe(2);
    expect(engine.detected).toBe(1);
    expect(engine.languages.every((lang) => lang === "pl")).toBe(true);
    expect(engine.closed).toBe(true);
  });

  it("gives every word to the speaker whose track it came from, in time order", async () => {
    const done = (await api(server, "GET", url("/transcript"), { token })).body as unknown as TranscriptFile;
    expect(done.words.every((word, index, all) => index === 0 || (all[index - 1]?.s ?? 0) <= word.s)).toBe(true);
    const anna = done.words.filter((word) => word.pid === "p1-anna");
    const bartek = done.words.filter((word) => word.pid === "p2-bartek");
    expect(anna.length).toBe(bartek.length);
    // Anna speaks at 10 s, 40 s, ...; Bartek at 25 s, 55 s, ...
    expect(anna[0]?.s).toBeGreaterThan(10_000);
    expect(anna[0]?.s).toBeLessThan(11_000);
    expect(bartek[0]?.s).toBeGreaterThan(25_000);
    expect(bartek[0]?.s).toBeLessThan(26_000);
  });

  it("sends the transcript file gzipped to a client that takes it", async () => {
    const zipped = await fetch(`${server.base}${url("/transcript")}`, { headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" } });
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    const words: TranscriptFile = (await zipped.json()) as TranscriptFile;
    expect(words.words.length).toBeGreaterThan(20);
  });
});

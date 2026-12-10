import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AsrEngine, AsrOptions, AsrSession, AsrWord } from "../../src/server/post/asr.js";
import { issueToken } from "../../src/server/tokens.js";
import type { JobRecord, ProjectFile } from "../../src/shared/project.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const SID = "auto-prepare-0001";
const STALLED = "auto-prepare-0002";
const CANCELED = "auto-prepare-0003";

/** Answers every chunk with two words, at once. */
class QuickEngine implements AsrEngine {
  readonly id = "quick";
  readonly model = "quick-1";
  async open(_ctx: unknown, _options: AsrOptions): Promise<AsrSession> {
    return {
      transcribe: async (files): Promise<AsrWord[][]> => files.map((): AsrWord[] => [{ w: "Hello,", s: 0.2, e: 0.5 }, { w: "world.", s: 0.6, e: 1 }]),
      detectLanguage: async () => "pl",
      close: async () => undefined,
    };
  }
}

describe.runIf(hasFfmpeg())("the server prepares an ended session by itself", () => {
  let server: TestServer;
  let token: string;
  const url = (route: string, sid = SID) => `/api/sessions/${sid}/project${route}`;
  const hostToken = (sid: string): string => issueToken(SECRET, { sid, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_AUTO_PREPARE: "on", POST_TRANSCRIPT_LANG: "pl" }, new QuickEngine());
    for (const sessionId of [SID, STALLED, CANCELED]) {
      await makeSyntheticSession({
        sessionId,
        storageDir: server.dir,
        durationSec: 40,
        eventsMs: [],
        participants: [
          { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true },
          { name: "Bartek", startOffsetMs: 3200, audioPpm: 0, clientClockPpm: 0, camera: false },
        ],
      });
    }
    token = hostToken(SID);
  }, 180_000);

  afterAll(async () => {
    await server.close();
  });

  it("queues one preparation however many callers ask at once, then runs the audio stage, the transcript and the proxies", async () => {
    // the remux hook and the page asking at the same moment
    await Promise.all([server.app.post.autoPrepare(SID), server.app.post.autoPrepare(SID), api(server, "POST", url(""), { token })]);
    const queued = server.app.post.jobs.list(SID);
    expect(queued.map((job) => job.kind)).toEqual(["conform"]);
    expect(queued[0]?.params).toEqual({ chain: true, lang: "pl" });

    await server.app.post.idle();
    const state = (await api(server, "GET", url(""), { token })).body as { project: ProjectFile; jobs: JobRecord[] };
    expect(state.project.conform.status).toBe("done");
    expect(state.project.transcript.status).toBe("done");
    expect(state.project.proxies?.status).toBe("done");
    const byKind = new Map(state.jobs.map((job) => [job.kind, job]));
    expect([...byKind.keys()].sort()).toEqual(["conform", "proxies", "transcribe"]);
    expect(byKind.get("transcribe")?.params).toEqual({ lang: "pl" });
    // the transcript and the proxies were queued by the audio stage's own handler, after it had started and before its job record is closed
    // (that write comes after the follow-ups are queued, so the end time of the audio job is no lower bound for their creation)
    const conformStart = byKind.get("conform")?.startedAtMs ?? Number.POSITIVE_INFINITY;
    expect(byKind.get("transcribe")?.createdAtMs).toBeGreaterThanOrEqual(conformStart);
    expect(byKind.get("proxies")?.createdAtMs).toBeGreaterThanOrEqual(conformStart);
  }, 240_000);

  it("leaves a prepared project alone when it is opened again", async () => {
    const before = server.app.post.jobs.list(SID).length;
    await api(server, "GET", url(""), { token });
    await server.app.post.autoPrepare(SID);
    expect(server.app.post.jobs.list(SID)).toHaveLength(before);
  });

  it("starts the transcript of a project whose audio is ready but whose transcript never started, when its page asks", async () => {
    // the old page-driven chain stopped here when the page was closed between the stages
    await server.app.post.store.create(STALLED);
    await server.app.post.jobs.enqueue(STALLED, "conform", {});
    await server.app.post.idle();
    const stalled = hostToken(STALLED);
    expect(((await api(server, "GET", url("", STALLED), { token: stalled })).body as { project: ProjectFile }).project.transcript.status).toBe("none");
    expect(server.app.post.jobs.list(STALLED).filter((job) => job.kind === "transcribe").map((job) => job.params)).toEqual([{ lang: "pl" }]);
    await server.app.post.idle();
    expect(((await api(server, "GET", url("", STALLED), { token: stalled })).body as { project: ProjectFile }).project.transcript.status).toBe("done");
  }, 240_000);

  it("does not start again a preparation the host canceled", async () => {
    const canceled = hostToken(CANCELED);
    await api(server, "POST", url("", CANCELED), { token: canceled });
    const [conform] = server.app.post.jobs.list(CANCELED);
    expect(conform?.kind).toBe("conform");
    await api(server, "POST", url(`/jobs/${conform?.id ?? ""}/cancel`, CANCELED), { token: canceled });
    await server.app.post.idle();
    await api(server, "GET", url("", CANCELED), { token: canceled });
    await server.app.post.autoPrepare(CANCELED);
    expect(server.app.post.jobs.list(CANCELED).map((job) => `${job.kind}:${job.status}`)).toEqual(["conform:canceled"]);
  }, 120_000);

  it("sends a large JSON answer gzipped to a client that takes it, and plain to one that does not", async () => {
    const zipped = await fetch(`${server.base}${url("")}`, { headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" } });
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(((await zipped.json()) as { project: ProjectFile }).project.id).toBe(SID);
    const plain = await fetch(`${server.base}${url("")}`, { headers: { authorization: `Bearer ${token}`, "accept-encoding": "identity" } });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(((await plain.json()) as { project: ProjectFile }).project.id).toBe(SID);
  });
});

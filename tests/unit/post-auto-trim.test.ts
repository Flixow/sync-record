import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const SID = "auto-trim-fixture-0001";

// Anna records from the start, Bartek arrives after 24 s: preparing the recordings cuts the wait (minus a 3 s pre-roll) once.
describe.runIf(hasFfmpeg())("automatic trim of the lead-in", () => {
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const conform = async (): Promise<void> => {
    expect((await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } })).status).toBe(202);
    await server.app.post.idle();
    const project = ((await api(server, "GET", url(""), { token })).body as { project: { conform: { status: string; error: string | null } } }).project;
    expect(project.conform, "the preparation finished").toMatchObject({ status: "done", error: null });
  };

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0" });
    await makeSyntheticSession({
      sessionId: SID,
      storageDir: server.dir,
      durationSec: 40,
      eventsMs: [30_000],
      participants: [
        { name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false },
        { name: "Bartek", startOffsetMs: 24_000, audioPpm: 0, clientClockPpm: 0, camera: false },
      ],
    });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
  }, 120_000);

  afterAll(async () => {
    await server.close();
  });

  it("writes the first revision of the cut list when the recordings are prepared", async () => {
    expect((await api(server, "GET", url("/edl"), { token })).body).toMatchObject({ rev: 0, removed: [] });
    await conform();
    const file = (await api(server, "GET", url("/edl"), { token })).body as { rev: number; removed: { s: number; e: number }[]; autoTrim?: { kind: string; ms: number } };
    expect(file.rev).toBe(1);
    expect(file.removed).toEqual([{ s: 0, e: 21_000 }]);
    expect(file.autoTrim).toEqual({ kind: "leadIn", ms: 21_000 });
  });

  it("keeps a user edit and the record of the trim when the user saves, and does not trim again on a second preparation", async () => {
    const saved = await api(server, "PUT", url("/edl"), { token, json: { baseRev: 1, removed: [] } });
    expect(saved.body).toMatchObject({ rev: 2, removed: [], autoTrim: { kind: "leadIn", ms: 21_000 } });
    await conform();
    expect((await api(server, "GET", url("/edl"), { token })).body).toMatchObject({ rev: 2, removed: [] });
  });
});

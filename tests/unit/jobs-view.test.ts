import { describe, expect, it } from "vitest";
import type { JobRecord } from "../../src/shared/project.js";
import { jobLine, jobPercent, jobsChip, jobTitle, jobWords, liveJobs } from "../../src/web/lib/jobs-view.js";

const job = (patch: Partial<JobRecord> & { id: string }): JobRecord => ({
  sid: "s",
  kind: "render",
  params: {},
  status: "queued",
  progress: 0,
  stage: null,
  error: null,
  attempts: 1,
  pid: null,
  createdAtMs: 1,
  startedAtMs: null,
  endedAtMs: null,
  result: null,
  ...patch,
});

const encoding = job({ id: "r1", status: "running", stage: "encode", progress: 0.1 + 0.88 * 0.45, params: { clip: "c1" }, startedAtMs: 1000, timing: { remainingMs: 14_200, startsInMs: null, queueAhead: 0 } });
const waiting = job({ id: "r2", status: "queued", createdAtMs: 2, params: { clip: "c2" }, timing: { remainingMs: 25_000, startsInMs: 14_200, queueAhead: 1 } });
const names: Record<string, string> = { c1: "Our own software", c2: "Why not Riverside" };
const nameOf = (id: string): string | undefined => names[id];

describe("the jobs of the server, in words", () => {
  it("puts the running job first, then the queue in the order it was made", () => {
    const later = job({ id: "r3", status: "queued", createdAtMs: 3 });
    expect(liveJobs([later, waiting, job({ id: "old", status: "done" }), encoding]).map((item) => item.id)).toEqual(["r1", "r2", "r3"]);
  });

  it("is idle when nothing runs or waits", () => {
    expect(jobsChip([])).toEqual({ idle: true, text: "Server: idle" });
    expect(jobsChip([job({ id: "x", status: "done" }), job({ id: "y", status: "failed" })]).idle).toBe(true);
  });

  it("says the stage, the time left and how many wait, for the render that runs", () => {
    expect(jobsChip([waiting, encoding])).toEqual({ idle: false, text: "Render: Building the video 45% · about 0:15 left · 1 queued" });
    expect(jobsChip([encoding]).text).toBe("Render: Building the video 45% · about 0:15 left");
  });

  it("says when a queued job starts when nothing of this page runs", () => {
    expect(jobsChip([waiting]).text).toBe("Render: Queued · starts in about 0:15");
  });

  it("names a short's render by the short, and the other jobs by their kind", () => {
    expect(jobTitle(encoding, nameOf)).toBe("Our own software");
    expect(jobTitle(job({ id: "z", params: { clip: "gone" } }), nameOf)).toBe("Short render");
    expect(jobTitle(job({ id: "e" }), nameOf)).toBe("Episode render");
    expect(jobTitle(job({ id: "c", kind: "conform" }), nameOf)).toBe("Preparing the preview");
    expect(jobTitle(job({ id: "t", kind: "transcribe" }), nameOf)).toBe("Transcription");
    expect(jobTitle(job({ id: "k", kind: "thumbnail-previews" }), nameOf)).toBe("Cover pictures");
    expect(jobTitle(job({ id: "q", kind: "something-new" }), nameOf)).toBe("Server task");
  });

  it("gives the other kinds their name and percent, not the stages of a render", () => {
    expect(jobWords(job({ id: "t", kind: "transcribe", status: "running", progress: 0.37 }))).toBe("Transcription 37%");
    expect(jobWords(job({ id: "c", kind: "conform", status: "running", progress: 0.5 }))).toBe("Preparing the preview 50%");
    expect(jobWords(job({ id: "t", kind: "transcribe" }))).toBe("Queued");
  });

  it("has a percent for the encode and for the other kinds, none for the stages without one", () => {
    expect(jobPercent(encoding)).toBe(45);
    expect(jobPercent(job({ id: "l", status: "running", stage: "loudness", progress: 0.05 }))).toBeNull();
    expect(jobPercent(job({ id: "t", kind: "transcribe", status: "running", progress: 0.37 }))).toBe(37);
    expect(jobPercent(waiting)).toBeNull();
  });

  it("describes a row of the list: the queue with its start time, the running job with its time left", () => {
    expect(jobLine(waiting, [encoding, waiting])).toBe("Queued, ahead of it: 1 · starts in about 0:15");
    expect(jobLine(encoding, [encoding, waiting])).toBe("Building the video 45% · about 0:15 left");
    // without the server's timing the page counts the jobs it knows that were made earlier
    const bare = job({ id: "b", status: "queued", createdAtMs: 5 });
    expect(jobLine(bare, [encoding, waiting, bare])).toBe("Queued, ahead of it: 2");
    expect(jobLine(job({ id: "first", status: "queued", createdAtMs: 1 }), [])).toBe("Queued");
  });
});

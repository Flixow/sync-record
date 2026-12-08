import { describe, expect, it } from "vitest";
import type { OutputCheck, ProjectFile, ProjectOutputs } from "../../src/shared/project.js";
import { readiness } from "../../src/web/lib/readiness.js";

const good: OutputCheck = { ok: true, problem: null, durationSec: 100, expectedSec: 100 };
const bad = (problem: NonNullable<OutputCheck["problem"]>): OutputCheck => ({ ok: false, problem, durationSec: null, expectedSec: 100 });

function project(conform: string, transcript: string, withAudio = true): ProjectFile {
  return { sources: [{ audio: withAudio ? {} : null }], conform: { status: conform }, transcript: { status: transcript } } as unknown as ProjectFile;
}

const outputs = (mix: OutputCheck, transcript: OutputCheck): ProjectOutputs => ({ mix, transcript: { ...transcript, words: transcript.ok ? 10 : null }, ready: mix.ok && transcript.ok });

describe("when the episode counts as ready", () => {
  it("judges by the stage statuses when the server sends no outputs", () => {
    expect(readiness(project("done", "done"), undefined)).toEqual({ ready: true, missing: [] });
    expect(readiness(project("done", "running"), undefined)).toEqual({ ready: false, missing: [] });
  });

  it("needs the server's verdict when it sends one", () => {
    expect(readiness(project("done", "done"), outputs(good, good)).ready).toBe(true);
  });

  it("names what is missing when both stages say done but the server did not find the files", () => {
    expect(readiness(project("done", "done"), outputs(bad("missing"), good))).toEqual({ ready: false, missing: ["mix"] });
    expect(readiness(project("done", "done"), outputs(good, bad("unreadable")))).toEqual({ ready: false, missing: ["transcript"] });
    expect(readiness(project("done", "done"), outputs(bad("wrong_duration"), bad("empty")))).toEqual({ ready: false, missing: ["mix", "transcript"] });
  });

  it("names both when the server says not ready without naming an output", () => {
    const odd: ProjectOutputs = { mix: good, transcript: { ...good, words: 5 }, ready: false };
    expect(readiness(project("done", "done"), odd)).toEqual({ ready: false, missing: ["mix", "transcript"] });
  });

  it("raises no warning while a stage has not ended: outputs that are not made yet are no failure", () => {
    expect(readiness(project("done", "running"), outputs(good, bad("not_made")))).toEqual({ ready: false, missing: [] });
    expect(readiness(project("running", "none"), outputs(bad("not_made"), bad("not_made")))).toEqual({ ready: false, missing: [] });
  });

  it("is not ready without any audio source", () => {
    expect(readiness(project("done", "done", false), undefined).ready).toBe(false);
  });
});

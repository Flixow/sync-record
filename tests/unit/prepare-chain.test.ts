import { describe, expect, it } from "vitest";
import { autoStartStage, type AutoStartInput } from "../../src/web/lib/prepare-chain.js";

const source = (audio: boolean) => ({ audio: audio ? { file: "a.m4a" } : null });
const input = (over: { conform?: string; transcript?: string; audio?: boolean; sources?: number } & Partial<Omit<AutoStartInput, "project">> = {}): AutoStartInput => ({
  autoPrepare: over.autoPrepare ?? true,
  tried: over.tried ?? false,
  busy: over.busy ?? false,
  lowDisk: over.lowDisk ?? false,
  project: {
    sources: Array.from({ length: over.sources ?? 2 }, () => source(over.audio ?? false)),
    conform: { status: over.conform ?? "none" },
    transcript: { status: over.transcript ?? "none" },
  } as unknown as AutoStartInput["project"],
});

describe("what a page starts by itself when it opens a project", () => {
  it("prepares the recordings of a project that was never prepared", () => {
    expect(autoStartStage(input())).toBe("conform");
  });

  it("writes the transcript of a project whose recordings are ready but whose transcript was never started", () => {
    expect(autoStartStage(input({ conform: "done", audio: true }))).toBe("transcribe");
  });

  it("leaves a stage that failed or was cancelled to the user's retry", () => {
    expect(autoStartStage(input({ conform: "failed" }))).toBeNull();
    expect(autoStartStage(input({ conform: "done", audio: true, transcript: "failed" }))).toBeNull();
    expect(autoStartStage(input({ conform: "done", audio: true, transcript: "done" }))).toBeNull();
  });

  it("starts nothing when the server setting is off, when a job runs, when it already tried or the disk is low", () => {
    expect(autoStartStage(input({ autoPrepare: false }))).toBeNull();
    expect(autoStartStage(input({ busy: true }))).toBeNull();
    expect(autoStartStage(input({ tried: true }))).toBeNull();
    expect(autoStartStage(input({ lowDisk: true }))).toBeNull();
  });

  it("starts nothing for a project without tracks, or when the recordings are ready but have no sound", () => {
    expect(autoStartStage(input({ sources: 0 }))).toBeNull();
    expect(autoStartStage(input({ conform: "done", audio: false }))).toBeNull();
  });
});

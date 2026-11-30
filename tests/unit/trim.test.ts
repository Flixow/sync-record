import { describe, expect, it } from "vitest";
import { DEFAULT_LEAD_IN, leadIn, participantStarts } from "../../src/shared/trim.js";
import type { ProjectSource } from "../../src/shared/project.js";

const source = (participantId: string, kind: ProjectSource["kind"], offsetMs: number, extra: Partial<ProjectSource> = {}): Pick<ProjectSource, "participantId" | "kind" | "offsetMs" | "hasAudio" | "hasVideo"> => ({
  participantId,
  kind,
  offsetMs,
  hasAudio: kind !== "screen" && kind !== "camera",
  hasVideo: kind === "camera" || kind === "screen",
  ...extra,
});

const project = (...sources: ReturnType<typeof source>[]): { sources: ProjectSource[] } => ({ sources: sources as unknown as ProjectSource[] });

describe("leadIn", () => {
  it("cuts the wait up to the pre-roll before the second participant", () => {
    const found = leadIn(project(source("host", "audio", 0), source("host", "camera", 0), source("guest", "audio", 125_000), source("guest", "camera", 125_400)));
    expect(found).toEqual({ s: 0, e: 125_000 - DEFAULT_LEAD_IN.preRollMs });
  });

  it("does nothing for a single participant", () => {
    expect(leadIn(project(source("host", "audio", 0), source("host", "camera", 0)))).toBeNull();
  });

  it("does nothing when the wait is shorter than the minimum", () => {
    expect(leadIn(project(source("host", "audio", 0), source("guest", "audio", 12_000)))).toBeNull();
    expect(leadIn(project(source("host", "audio", 0), source("guest", "audio", 13_000)))).toEqual({ s: 0, e: 10_000 });
  });

  it("uses the earliest source of a participant and ignores screen shares and silent video", () => {
    const starts = participantStarts(project(source("host", "audio", 0), source("guest", "screen", 5000), source("guest", "audio", 90_000), source("guest", "audio", 60_000), source("ghost", "camera", 1000, { hasVideo: false })));
    expect(starts).toEqual([0, 60_000]);
  });

  it("takes the second participant to arrive, whoever it is", () => {
    const found = leadIn(project(source("a", "audio", 0), source("b", "audio", 70_000), source("c", "audio", 20_000)));
    expect(found).toEqual({ s: 0, e: 17_000 });
  });
});

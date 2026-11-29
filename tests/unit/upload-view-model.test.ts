import { describe, expect, it } from "vitest";
import type { Manifest } from "../../src/shared/protocol.js";
import { ownProgress, stillUploading, uploadModeLine, uploadsFromManifest } from "../../src/web/lib/upload-view-model.js";

describe("the upload mode line", () => {
  it.each([
    ["full", true, null],
    ["trickle", true, "trickle"],
    ["paused", true, "paused"],
    ["trickle", false, null], // nothing to upload: nothing to say
    ["paused", false, null],
  ] as const)("%s with unfinished=%s", (mode, unfinished, expected) => {
    expect(uploadModeLine(mode, unfinished)).toBe(expected);
  });
});

describe("own progress after a take", () => {
  it("is null with no recordings", () => expect(ownProgress([])).toBeNull());
  it("is done when everything is complete", () => {
    expect(ownProgress([{ total: 10, uploaded: 10, complete: true }])).toEqual({ percent: 100, done: true });
  });
  it("never says 100 while something is missing, and never 0 once bytes arrived", () => {
    expect(ownProgress([{ total: 1000, uploaded: 999, complete: false }])).toEqual({ percent: 99, done: false });
    expect(ownProgress([{ total: 1_000_000, uploaded: 1, complete: false }])).toEqual({ percent: 1, done: false });
    expect(ownProgress([{ total: 1000, uploaded: 0, complete: false }])).toEqual({ percent: 0, done: false });
  });
  it("counts a complete recording at its full size next to a running one", () => {
    expect(ownProgress([{ total: 100, uploaded: 0, complete: true }, { total: 100, uploaded: 50, complete: false }])).toEqual({ percent: 75, done: false });
  });
  it("does not exceed the size of the recording when the uploader is ahead of the file", () => {
    expect(ownProgress([{ total: 100, uploaded: 500, complete: false }])).toEqual({ percent: 99, done: false });
  });
});

describe("what the host's manifest says about uploads", () => {
  const manifest = {
    participants: [
      { participantId: "p1", displayName: "Host", tracks: [{ status: "ok", bytesReceived: 5 }] },
      { participantId: "p2", displayName: "Bartek", tracks: [{ status: "receiving", bytesReceived: 7 }, { status: "ok", bytesReceived: 3 }] },
      { participantId: "p3", displayName: "Nothing yet", tracks: [] },
    ],
  } as unknown as Manifest;

  it("lists people with tracks and counts the ones that are still arriving", () => {
    expect(uploadsFromManifest(manifest)).toEqual([
      { participantId: "p1", name: "Host", receiving: 0, bytesReceived: 5 },
      { participantId: "p2", name: "Bartek", receiving: 1, bytesReceived: 10 },
    ]);
    expect(uploadsFromManifest(null)).toEqual([]);
  });

  it("warns before ending the session about everybody who still sends, the host included, once", () => {
    const uploads = uploadsFromManifest(manifest);
    expect(stillUploading(uploads, false, "Host")).toEqual(["Bartek"]);
    expect(stillUploading(uploads, true, "Host")).toEqual(["Bartek", "Host"]);
    expect(stillUploading([{ participantId: "p1", name: "Host", receiving: 1, bytesReceived: 1 }], true, "Host")).toEqual(["Host"]);
    expect(stillUploading([], false, "Host")).toEqual([]);
  });
});

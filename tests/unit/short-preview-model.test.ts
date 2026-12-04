import { describe, expect, it } from "vitest";
import { fileMeta, hasFileView, modeOf, whenWords } from "../../src/web/lib/short-preview-model.js";
import type { OpenFile, OpenShort } from "../../src/web/lib/shorts-open.js";

const file: OpenFile = { url: "/f.mp4?v=1", srtUrl: null, downloadName: "short.mp4", srtName: "short.srt", bytes: 2_516_582, durationMs: 31_400, createdAtMs: Date.UTC(2026, 11, 3, 14, 32), audio: false };
const open = (patch: Partial<OpenShort>): OpenShort => ({ id: "c1", name: "A short", state: "approved", request: {} as OpenShort["request"], fragments: [], setEdge: () => null, file: null, changed: false, job: undefined, render: () => undefined, estimateMs: 25_000, ...patch });

describe("what the preview column shows", () => {
  it("shows the live preview when there is no file to show", () => {
    for (const state of ["proposal", "approved", "queued", "rendering", "failed"] as const) {
      expect(hasFileView(open({ state }))).toBe(false);
      expect(modeOf(open({ state }), "file")).toBe("live");
    }
  });

  it("shows the file of a finished short, and the message of one whose file is gone, until the person picks the live preview", () => {
    expect(modeOf(open({ state: "done", file }), null)).toBe("file");
    expect(modeOf(open({ state: "deleted" }), null)).toBe("file");
    expect(hasFileView(open({ state: "deleted" }))).toBe(true);
    expect(modeOf(open({ state: "done", file }), "live")).toBe("live");
    expect(modeOf(open({ state: "deleted" }), "live")).toBe("live");
  });

  it("shows the live preview of a short that has a file but is rendering again, unless the person asked for the file", () => {
    expect(modeOf(open({ state: "rendering", file }), null)).toBe("live");
    expect(modeOf(open({ state: "queued", file }), "file")).toBe("file");
  });
});

describe("the words about the file", () => {
  const now = Date.UTC(2026, 11, 3, 18, 0);

  it("says today, yesterday or the date, with the time", () => {
    expect(whenWords(Date.UTC(2026, 11, 3, 14, 32), now, "en", "UTC")).toBe("today at 14:32");
    expect(whenWords(Date.UTC(2026, 11, 2, 21, 10), now, "en", "UTC")).toBe("yesterday at 21:10");
    expect(whenWords(Date.UTC(2026, 10, 20, 9, 5), now, "en", "UTC")).toBe("November 20 at 09:05");
    expect(whenWords(Date.UTC(2025, 10, 20, 9, 5), now, "en", "UTC")).toContain("2025");
  });

  it("writes the date and the time in the language it is given (the words around them are the page's)", () => {
    expect(whenWords(Date.UTC(2026, 10, 20, 9, 5), now, "pl", "UTC")).toBe("20 listopada at 09:05");
  });

  it("gives format, length, size and render time of a video, and of an audio file", () => {
    expect(fileMeta(file, now, "en", "UTC")).toBe("MP4 · 1080×1920 · 00:31.4 · 2.4 MB · rendered today at 14:32");
    expect(fileMeta({ ...file, audio: true }, now, "en", "UTC")).toBe("MP3 · 00:31.4 · 2.4 MB · rendered today at 14:32");
  });
});

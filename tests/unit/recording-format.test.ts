import { describe, expect, it } from "vitest";
import { recordingExtension } from "../../src/shared/recording-format.js";

describe("recordingExtension", () => {
  it("puts H.264 and Matroska tracks in .mkv, because the WebM muxer refuses H.264", () => {
    expect(recordingExtension("video/x-matroska;codecs=avc1")).toBe("mkv");
    expect(recordingExtension("video/x-matroska")).toBe("mkv");
    expect(recordingExtension("video/webm;codecs=h264")).toBe("mkv");
    expect(recordingExtension("video/webm;codecs=avc1.42E01E")).toBe("mkv");
  });

  it("keeps VP8, VP9 and Opus tracks in .webm, whatever the case of the mime", () => {
    expect(recordingExtension("video/webm;codecs=vp8")).toBe("webm");
    expect(recordingExtension("video/webm;codecs=vp9")).toBe("webm");
    expect(recordingExtension("audio/webm;codecs=opus")).toBe("webm");
    expect(recordingExtension("Video/WebM;Codecs=VP8")).toBe("webm");
    expect(recordingExtension("video/webm")).toBe("webm");
  });
});

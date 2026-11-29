import { describe, expect, it } from "vitest";
import { decideCaptureMode } from "../../src/web/lib/support.js";

describe("capture mode decision", () => {
  it("records when the recording check passes, whatever WebRTC says", () => {
    expect(decideCaptureMode([], [])).toBe("recorded");
    expect(decideCaptureMode([], ["WebRTC"])).toBe("recorded");
  });
  it("does not refuse a browser that cannot record but has WebRTC: it joins call only", () => {
    expect(decideCaptureMode(["OPFS", "Chromium-based browser"], [])).toBe("callOnly");
    expect(decideCaptureMode(["MediaRecorder"], [])).toBe("callOnly");
  });
  it("keeps the unsupported screen for a browser that can do neither", () => {
    expect(decideCaptureMode(["OPFS"], ["WebRTC"])).toBeNull();
  });
});

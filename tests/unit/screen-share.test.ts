import { describe, expect, it } from "vitest";
import { displayCaptureOptions, screenControls, segmentNumber, takeContinues, type RecorderState } from "../../src/web/lib/screen-share.js";

const audio: RecorderState = { kind: "audio", active: true };
const camera: RecorderState = { kind: "camera", active: true };
const screen = (active: boolean): RecorderState => ({ kind: "screen", active });

describe("screen share controls", () => {
  it("offers Share while in the conversation or a take with nothing shared, and Stop only while a share runs", () => {
    expect(screenControls(false, false, false)).toEqual({ share: false, stop: false });
    expect(screenControls(true, false, false)).toEqual({ share: true, stop: false });
    expect(screenControls(true, true, false)).toEqual({ share: false, stop: true });
    // a share survives the end of a take and the call: it can always be stopped
    expect(screenControls(false, true, false)).toEqual({ share: false, stop: true });
  });

  it("does not offer a second Share while the picker is open", () => {
    expect(screenControls(true, false, true)).toEqual({ share: false, stop: false });
    expect(screenControls(true, true, true)).toEqual({ share: false, stop: true });
  });

  it("keeps the take going when the screen stops and ends it only when nothing records any more", () => {
    expect(takeContinues([audio, camera, screen(false)])).toBe(true);
    expect(takeContinues([{ ...audio, active: false }, { ...camera, active: false }, screen(true)])).toBe(true);
    expect(takeContinues([{ ...audio, active: false }, screen(false)])).toBe(false);
    expect(takeContinues([])).toBe(false);
  });

  it("numbers the shares of a take among the screens only", () => {
    const first = screen(false);
    const second = screen(false);
    const list = [audio, camera, first, second];
    expect(segmentNumber(list, first)).toBe(1);
    expect(segmentNumber(list, second)).toBe(2);
    expect(segmentNumber(list, camera)).toBe(1);
  });

  it("asks the browser to leave out the in-bar window switch, so a new window is a new segment", () => {
    expect(displayCaptureOptions()).toMatchObject({ audio: false, surfaceSwitching: "exclude" });
  });

  it("caps the capture: a Retina screen is scaled into 1920x1080 and taken at no more than 30 fps", () => {
    const video = displayCaptureOptions().video as MediaTrackConstraints;
    expect(video.width).toEqual({ max: 1920 });
    expect(video.height).toEqual({ max: 1080 });
    expect((video.frameRate as ConstrainDoubleRange).max).toBeLessThanOrEqual(30);
  });
});

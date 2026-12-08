import { describe, expect, it } from "vitest";
import { proxyPosition } from "../../src/web/lib/proxy-clock.js";

describe("proxyPosition", () => {
  it("seeks the proxy to the project time minus its start", () => {
    expect(proxyPosition(12_500, 10_000, 600)).toEqual({ at: 2.5, show: true });
  });

  it("shows nothing before the start and waits at 0", () => {
    expect(proxyPosition(9_999, 10_000, 600)).toEqual({ at: 0, show: false });
    expect(proxyPosition(10_000, 10_000, 600)).toEqual({ at: 0, show: true });
  });

  it("shows nothing after the proxy has ended, within a frame or two of slack", () => {
    expect(proxyPosition(70_000, 10_000, 60)).toEqual({ at: 60, show: true });
    expect(proxyPosition(70_050, 10_000, 60).show).toBe(true);
    expect(proxyPosition(70_200, 10_000, 60).show).toBe(false);
  });

  it("shows the picture while the duration is not known yet", () => {
    expect(proxyPosition(5_000, 0, Number.NaN).show).toBe(true);
  });

  it("treats a proxy without a start as one that starts at project time 0", () => {
    expect(proxyPosition(500_000, undefined, 600)).toEqual({ at: 500, show: true });
  });
});

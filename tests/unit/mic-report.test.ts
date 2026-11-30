import { describe, expect, it } from "vitest";
import {
  METER_FLOOR_DB,
  MIC_REPORT_FLOOR_DB,
  MIC_REPORT_INTERVAL_MS,
  MIC_REPORT_STALE_MS,
  MicReportBatch,
  MicReports,
  encodeMicReport,
  meterFraction,
  needsAttention,
  parseMicReport,
} from "../../src/web/lib/mic-report.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("the microphone report between guest and host", () => {
  it("survives the trip", () => {
    const report = { state: "quiet", peakDb: -41, micActive: true } as const;
    expect(parseMicReport(encodeMicReport(report))).toEqual(report);
  });

  it("carries silence and nonsense peaks as the floor or the ceiling, never as a non-number", () => {
    expect(parseMicReport(encodeMicReport({ state: "silent", peakDb: Number.NEGATIVE_INFINITY, micActive: true }))?.peakDb).toBe(MIC_REPORT_FLOOR_DB);
    expect(parseMicReport(encodeMicReport({ state: "ok", peakDb: Number.NaN, micActive: true }))?.peakDb).toBe(MIC_REPORT_FLOOR_DB);
    expect(parseMicReport(encodeMicReport({ state: "clipping", peakDb: 3, micActive: true }))?.peakDb).toBe(0);
    expect(parseMicReport(bytes('{"v":1,"s":"ok","p":-500,"m":true}'))?.peakDb).toBe(MIC_REPORT_FLOOR_DB);
  });

  it.each([
    ["empty", ""],
    ["not json", "level: quiet"],
    ["an array", "[1]"],
    ["null", "null"],
    ["another version", '{"v":2,"s":"ok","p":-20,"m":true}'],
    ["no version", '{"s":"ok","p":-20,"m":true}'],
    ["an unknown state", '{"v":1,"s":"loud","p":-20,"m":true}'],
    ["a state that is not a string", '{"v":1,"s":1,"p":-20,"m":true}'],
    ["a peak that is a string", '{"v":1,"s":"ok","p":"-20","m":true}'],
    ["a missing peak", '{"v":1,"s":"ok","m":true}'],
    ["a mic flag that is not a boolean", '{"v":1,"s":"ok","p":-20,"m":"yes"}'],
    ["a null peak (what JSON makes of -Infinity)", '{"v":1,"s":"ok","p":null,"m":true}'],
  ])("rejects %s", (_name, text) => {
    expect(parseMicReport(bytes(text))).toBeNull();
  });

  it("rejects invalid UTF-8 and an oversized payload", () => {
    expect(parseMicReport(new Uint8Array([0xff, 0xfe, 0x7b]))).toBeNull();
    expect(parseMicReport(bytes(`{"v":1,"s":"ok","p":-20,"m":true,"x":"${"a".repeat(300)}"}`))).toBeNull();
  });
});

describe("what the host knows about a guest", () => {
  const report = { state: "quiet", peakDb: -40, micActive: true } as const;

  it("is unknown without a report", () => {
    expect(new MicReports().level("p2", 1000)).toEqual({ kind: "unknown" });
  });

  it("shows the state of a fresh report, up to and including the stale limit, then unknown", () => {
    const reports = new MicReports();
    reports.set("p2", report, 10_000);
    expect(reports.level("p2", 10_000)).toEqual({ kind: "quiet", peakDb: -40 });
    expect(reports.level("p2", 10_000 + MIC_REPORT_STALE_MS)).toEqual({ kind: "quiet", peakDb: -40 });
    expect(reports.level("p2", 10_000 + MIC_REPORT_STALE_MS + 1)).toEqual({ kind: "unknown" });
  });

  it("is unknown when the host's clock went backwards, and muted (not quiet) while the guest's microphone is off", () => {
    const reports = new MicReports();
    reports.set("p2", report, 10_000);
    expect(reports.level("p2", 9_000)).toEqual({ kind: "unknown" });
    reports.set("p2", { state: "silent", peakDb: MIC_REPORT_FLOOR_DB, micActive: false }, 11_000);
    expect(reports.level("p2", 11_500)).toEqual({ kind: "muted" });
  });

  it("forgets a guest who left, and keeps the guests apart", () => {
    const reports = new MicReports();
    reports.set("p2", report, 1000);
    reports.set("p3", { state: "ok", peakDb: -12, micActive: true }, 1000);
    reports.drop("p2");
    expect(reports.level("p2", 1500)).toEqual({ kind: "unknown" });
    expect(reports.level("p3", 1500)).toEqual({ kind: "ok", peakDb: -12 });
  });

  it("asks for attention only for a microphone that is too quiet or silent", () => {
    expect(needsAttention({ kind: "quiet", peakDb: -40 })).toBe(true);
    expect(needsAttention({ kind: "silent", peakDb: -90 })).toBe(true);
    for (const kind of ["ok", "clipping"] as const) expect(needsAttention({ kind, peakDb: -10 })).toBe(false);
    expect(needsAttention({ kind: "unknown" })).toBe(false);
    expect(needsAttention({ kind: "muted" })).toBe(false);
  });
});

describe("MicReportBatch", () => {
  it("sends the highest peak of one interval and starts the next interval empty", () => {
    const batch = new MicReportBatch();
    expect(batch.push(0, -40, "ok", true)).toBeNull();
    expect(batch.push(500, -20, "ok", true)).toBeNull();
    expect(batch.push(MIC_REPORT_INTERVAL_MS - 1, -35, "ok", true)).toBeNull(); // one millisecond short
    expect(batch.push(MIC_REPORT_INTERVAL_MS, -50, "quiet", true)).toEqual({ state: "quiet", peakDb: -20, micActive: true });
    expect(batch.push(MIC_REPORT_INTERVAL_MS + 100, -60, "quiet", false)).toBeNull();
    expect(batch.push(2 * MIC_REPORT_INTERVAL_MS, Number.NEGATIVE_INFINITY, "silent", false)).toEqual({ state: "silent", peakDb: -60, micActive: false });
  });

  it("starts over when time goes backwards", () => {
    const batch = new MicReportBatch();
    batch.push(5000, -10, "clipping", true);
    expect(batch.push(1000, -45, "ok", true)).toBeNull();
    expect(batch.push(2000, -46, "ok", true)).toEqual({ state: "ok", peakDb: -45, micActive: true });
  });
});

describe("meterFraction", () => {
  it("is empty at the floor and below, full at 0 dBFS and above, and linear in decibels between", () => {
    expect(meterFraction(METER_FLOOR_DB)).toBe(0);
    expect(meterFraction(METER_FLOOR_DB - 20)).toBe(0);
    expect(meterFraction(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(meterFraction(Number.NaN)).toBe(0);
    expect(meterFraction(0)).toBe(1);
    expect(meterFraction(6)).toBe(1);
    expect(meterFraction(-30)).toBeCloseTo(0.5, 10);
    expect(meterFraction(-59)).toBeCloseTo(1 / 60, 10);
  });
});

/**
 * The level of a guest's microphone, as the guest's own client measures it, and how the host reads it (AU4).
 *
 * The guest's client already judges its recorded microphone (`LevelPolicy`); once a second it tells the host the state and the
 * peak of the last second in a LiveKit data message. Nothing here touches the recording path (ADR 0001): the numbers come from the
 * same analyser that feeds the guest's own level warning. The host never trusts the payload for *who* sent it, only LiveKit's
 * participant identity; a payload that is malformed, from the future or too old is "unknown", never a state.
 */
import type { LevelState } from "./level-policy.js";

/** LiveKit data message topic of a microphone report. */
export const MIC_REPORT_TOPIC = "sr.mic-level";

/** Version of the payload; a report with another version is ignored. */
export const MIC_REPORT_VERSION = 1;

/** The guest sends one report per this many milliseconds. */
export const MIC_REPORT_INTERVAL_MS = 1000;

/** A report older than this (host clock, from its arrival) is no longer news: three missed reports plus slack. */
export const MIC_REPORT_STALE_MS = 4500;

/** Peaks are carried and shown between these dBFS values. */
export const MIC_REPORT_FLOOR_DB = -90;

const MAX_PAYLOAD_BYTES = 256;
const STATES: readonly LevelState[] = ["ok", "silent", "quiet", "clipping"];

export interface MicReport {
  /** The guest's `LevelPolicy` state of the recorded microphone. */
  state: LevelState;
  /** Highest peak of the last second, dBFS (`MIC_REPORT_FLOOR_DB` for silence). */
  peakDb: number;
  /** False while the guest's call microphone is muted (a self mute or the host's). */
  micActive: boolean;
}

/** What the host knows about one guest's microphone right now. */
export type SourceLevel =
  | { kind: "unknown" }
  | { kind: "muted" }
  | { kind: LevelState; peakDb: number };

const clampDb = (db: number): number => (Number.isNaN(db) ? MIC_REPORT_FLOOR_DB : Math.round(Math.min(0, Math.max(MIC_REPORT_FLOOR_DB, db))));

/** The payload of a report: compact JSON, -Infinity and NaN carried as the floor. */
export function encodeMicReport(report: MicReport): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify({ v: MIC_REPORT_VERSION, s: report.state, p: clampDb(report.peakDb), m: report.micActive }));
}

/** Reads a payload from the network. Null for anything that is not exactly a report of this version. */
export function parseMicReport(payload: Uint8Array): MicReport | null {
  if (payload.byteLength === 0 || payload.byteLength > MAX_PAYLOAD_BYTES) return null;
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const { v, s, p, m } = data as Record<string, unknown>;
  if (v !== MIC_REPORT_VERSION || typeof m !== "boolean") return null;
  if (typeof s !== "string" || !STATES.includes(s as LevelState)) return null;
  if (typeof p !== "number" || !Number.isFinite(p)) return null;
  return { state: s as LevelState, peakDb: clampDb(p), micActive: m };
}

interface Stored {
  report: MicReport;
  atMs: number;
}

/** The latest report of each guest, stamped with the host's clock when it arrived (the guest's clock is never compared). */
export class MicReports {
  private readonly latest = new Map<string, Stored>();

  set(identity: string, report: MicReport, atMs: number): void {
    this.latest.set(identity, { report, atMs });
  }

  drop(identity: string): void {
    this.latest.delete(identity);
  }

  clear(): void {
    this.latest.clear();
  }

  /** What is known about `identity` at `nowMs`: unknown without a fresh report, muted while their microphone is off. */
  level(identity: string, nowMs: number): SourceLevel {
    const stored = this.latest.get(identity);
    if (!stored) return { kind: "unknown" };
    const age = nowMs - stored.atMs;
    if (age < 0 || age > MIC_REPORT_STALE_MS) return { kind: "unknown" };
    if (!stored.report.micActive) return { kind: "muted" };
    return { kind: stored.report.state, peakDb: stored.report.peakDb };
  }
}

/** True when the host should be warned about this microphone: nobody can be heard, or only barely. */
export function needsAttention(level: SourceLevel): boolean {
  return level.kind === "quiet" || level.kind === "silent";
}

/**
 * Collects the 10 Hz peaks of the guest's own monitor into one report per interval: the highest peak of the interval, with the state
 * and mic flag as they are when it closes. The first report goes out one interval after the first peak.
 */
export class MicReportBatch {
  private startedAtMs: number | null = null;
  private peakDb = Number.NEGATIVE_INFINITY;

  push(atMs: number, peakDb: number, state: LevelState, micActive: boolean): MicReport | null {
    if (this.startedAtMs === null || atMs < this.startedAtMs) {
      this.startedAtMs = atMs;
      this.peakDb = Number.NEGATIVE_INFINITY;
    }
    if (!Number.isNaN(peakDb)) this.peakDb = Math.max(this.peakDb, peakDb);
    if (atMs - this.startedAtMs < MIC_REPORT_INTERVAL_MS) return null;
    const report: MicReport = { state, peakDb: clampDb(this.peakDb), micActive };
    this.startedAtMs = atMs;
    this.peakDb = Number.NEGATIVE_INFINITY;
    return report;
  }
}

/** Range of the on-screen meter, dBFS: quieter than the bottom is an empty bar. */
export const METER_FLOOR_DB = -60;

/** 0..1 height of a meter bar for a peak in dBFS, linear in decibels between `METER_FLOOR_DB` and 0. */
export function meterFraction(peakDb: number): number {
  if (Number.isNaN(peakDb) || peakDb <= METER_FLOOR_DB) return 0;
  if (peakDb >= 0) return 1;
  return (peakDb - METER_FLOOR_DB) / -METER_FLOOR_DB;
}

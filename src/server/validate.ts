import { CAPTURE_EVENT_KINDS, CAPTURE_TRIGGERS, ID_PATTERN, MAX_CAPTURE_EVENTS, MARKER_KINDS, START_REASONS, STUDIO_FALLBACK_LEVELS, STUDIO_FALLBACK_REASONS, TRACK_KINDS, isStudioId, isStudioSeat, type CaptureEvent, type CaptureEventKind, type CaptureTrigger, type ClockSample, type StartReason, type EndReason, type MarkerRecord, type StudioFallback, type StudioFallbackLevel, type StudioFallbackReason, type StudioId, type StudioTrackInfo, type TrackKind } from "../shared/protocol.js";
import { HttpError } from "./errors.js";

const bad = (field: string): HttpError => new HttpError(400, "invalid_field", { field });

export function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad("body");
  return value as Record<string, unknown>;
}

export function str(value: unknown, field: string, max: number, min = 1): string {
  if (typeof value !== "string") throw bad(field);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) throw bad(field);
  return trimmed;
}

export function displayName(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw bad(field);
  const cleaned = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim();
  if (cleaned.length < 1 || cleaned.length > max) throw bad(field);
  return cleaned;
}

export function num(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw bad(field);
  return value;
}

export function nonNegativeInt(value: unknown, field: string): number {
  const n = num(value, field);
  if (!Number.isInteger(n) || n < 0) throw bad(field);
  return n;
}

export function id(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw bad(field);
  return value;
}

export function kind(value: unknown, field: string): TrackKind {
  if (typeof value !== "string" || !(TRACK_KINDS as readonly string[]).includes(value)) throw bad(field);
  return value as TrackKind;
}

const END_REASONS: readonly EndReason[] = ["stopped", "takeStopped", "removed", "trackEnded", "trackMuted", "stalled", "micChanged", "sessionEnded", "crash", "forced", "error"];
export function endReason(value: unknown, field: string): EndReason {
  if (typeof value !== "string" || !(END_REASONS as readonly string[]).includes(value)) throw bad(field);
  return value as EndReason;
}

export function clockSamples(value: unknown, field: string): ClockSample[] {
  if (!Array.isArray(value) || value.length > 500) throw bad(field);
  return value.map((item) => {
    const o = asObject(item);
    return { atClientMs: num(o.atClientMs, field), offsetMs: num(o.offsetMs, field), rttMs: num(o.rttMs, field) };
  });
}

export function markers(value: unknown, field: string): MarkerRecord[] {
  if (!Array.isArray(value) || value.length > 200) throw bad(field);
  return value.map((item) => {
    const o = asObject(item);
    const markerKind = o.kind;
    if (typeof markerKind !== "string" || !(MARKER_KINDS as readonly string[]).includes(markerKind)) throw bad(field);
    return {
      id: str(o.id, field, 64),
      kind: markerKind as MarkerRecord["kind"],
      atClientMs: num(o.atClientMs, field),
      outputLatencyMs: o.outputLatencyMs === null ? null : num(o.outputLatencyMs, field),
    };
  });
}

export function settings(value: unknown, field: string): Record<string, number | string | boolean | null> {
  const o = asObject(value);
  const entries = Object.entries(o);
  if (entries.length > 32) throw bad(field);
  const out: Record<string, number | string | boolean | null> = {};
  for (const [key, item] of entries) {
    if (key.length > 64) throw bad(field);
    if (item === null || typeof item === "number" || typeof item === "boolean") out[key] = item;
    else if (typeof item === "string" && item.length <= 256) out[key] = item;
    else throw bad(field);
  }
  return out;
}

export function startReason(value: unknown, field: string): StartReason {
  if (typeof value !== "string" || !(START_REASONS as readonly string[]).includes(value)) throw bad(field);
  return value as StartReason;
}

export function captureEvents(value: unknown, field: string): CaptureEvent[] {
  if (!Array.isArray(value) || value.length > MAX_CAPTURE_EVENTS) throw bad(field);
  return value.map((item) => {
    const o = asObject(item);
    const event = o.event;
    if (typeof event !== "string" || !(CAPTURE_EVENT_KINDS as readonly string[]).includes(event)) throw bad(field);
    const out: CaptureEvent = { id: str(o.id, field, 64), atClientMs: num(o.atClientMs, field), offsetMs: num(o.offsetMs, field), event: event as CaptureEventKind };
    const trigger = o.trigger;
    if (event === "lost" || event === "reacquire" || trigger !== undefined) {
      if (typeof trigger !== "string" || !(CAPTURE_TRIGGERS as readonly string[]).includes(trigger)) throw bad(field);
      out.trigger = trigger as CaptureTrigger;
    }
    if (o.attempt !== undefined) out.attempt = nonNegativeInt(o.attempt, field);
    if (o.device !== undefined) {
      if (o.device !== "same" && o.device !== "default" && o.device !== "chosen") throw bad(field);
      out.device = o.device;
    }
    if (o.result !== undefined) {
      if (o.result !== "ok" && o.result !== "failed" && o.result !== "gaveUp") throw bad(field);
      out.result = o.result;
    }
    if (o.error !== undefined) out.error = str(o.error, field, 64);
    if (o.decision !== undefined) {
      if (o.decision !== "start" && o.decision !== "wait") throw bad(field);
      out.decision = o.decision;
    }
    if (o.missing !== undefined) {
      if (!Array.isArray(o.missing) || o.missing.length > 8) throw bad(field);
      out.missing = o.missing.map((item) => str(item, field, 32));
    }
    if (o.microphones !== undefined) out.microphones = nonNegativeInt(o.microphones, field);
    return out;
  });
}

/** A studio id, or null for plain tiles (`null` is a value of its own: absent means "no change", which the caller decides). */
export function studioSetting(value: unknown, field: string): StudioId | null {
  if (value === null) return null;
  if (!isStudioId(value)) throw bad(field);
  return value;
}

export function studioSeat(value: unknown, field: string): number {
  if (!isStudioSeat(value)) throw bad(field);
  return value;
}

/** The studio and seat a studio track shows. */
export function studioTrack(value: unknown, field: string): StudioTrackInfo {
  const o = asObject(value);
  if (!isStudioId(o.id)) throw bad(field);
  const info: StudioTrackInfo = { id: o.id, seat: studioSeat(o.seat, field) };
  if (o.cameraOffsetMs !== undefined) {
    // a client clock difference of two camera frames: a number, and not further than a day
    if (typeof o.cameraOffsetMs !== "number" || !Number.isFinite(o.cameraOffsetMs) || Math.abs(o.cameraOffsetMs) > 86_400_000) throw bad(field);
    info.cameraOffsetMs = o.cameraOffsetMs;
  }
  return info;
}

export function studioFallback(value: unknown, field: string): StudioFallback {
  const o = asObject(value);
  const { level, reason } = o;
  if (typeof level !== "string" || !(STUDIO_FALLBACK_LEVELS as readonly string[]).includes(level)) throw bad(field);
  if (typeof reason !== "string" || !(STUDIO_FALLBACK_REASONS as readonly string[]).includes(reason)) throw bad(field);
  return { level: level as StudioFallbackLevel, reason: reason as StudioFallbackReason };
}

import { describe, expect, it } from "vitest";
import type { ManifestParticipant, ManifestTake, ManifestTrack, StartReason } from "../../src/shared/protocol.js";
import { explainStarts, START_NOTE_THRESHOLD_MS, type StartSource } from "../../src/shared/start-notes.js";

// Invented numbers of the shape of the real case: the take starts, the guest joins 23 s later and records 131 s after joining.
const T0 = 1_000_000_000;
const sec = (n: number): number => T0 + n * 1000;

function track(id: string, patch: Partial<ManifestTrack> = {}): ManifestTrack {
  return { trackId: id, kind: "audio", segment: 1, file: `${id}.webm`, mime: "audio/webm", settings: {}, startCallClientMs: 0, startClientMs: 0, startServerMsEstimated: T0, clock: { convention: "serverTimeMs = clientTimeMs + offsetMs", offsetMs: 0, rttMs: 0, uncertaintyMs: null, samples: [] }, markers: [], endClientMs: null, endReason: null, bytesReceived: 1, chunkCount: 1, durationSec: 60, status: "ok", error: null, ...patch };
}

function person(id: string, joinedAtS: number, tracks: ManifestTrack[], patch: Partial<ManifestParticipant> = {}): ManifestParticipant {
  return { participantId: id, displayName: id, host: false, joinedAtServerMs: sec(joinedAtS), consent: null, userAgent: null, tracks, ...patch };
}

function src(id: string, participantId: string, offsetS: number, patch: Partial<StartSource> = {}): StartSource {
  return { id, participantId, kind: "audio", segment: 1, offsetMs: offsetS * 1000, timelineDurationMs: 60_000, ...patch };
}

const take = (number: number, startS: number, endS: number | null): ManifestTake => ({ number, startedAtServerMs: sec(startS), endedAtServerMs: endS === null ? null : sec(endS) });

describe("explainStarts", () => {
  it("says nothing about a participant present from the take start", () => {
    const notes = explainStarts({
      manifest: { participants: [person("host", -30, [track("h")]), person("guest", -10, [track("g", { take: 1 })])], takes: [take(1, 0, 600)] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("g", "guest", 1.5)],
    });
    expect(notes).toEqual([]);
  });

  it("says a guest joined a running take and started at once", () => {
    const notes = explainStarts({
      manifest: { participants: [person("host", -30, [track("h")]), person("guest", 23, [track("g", { take: 1, startServerMsEstimated: sec(25) })])], takes: [take(1, 0, 600)] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("g", "guest", 25)],
    });
    expect(notes).toEqual([{ participantId: "guest", trackId: "g", kind: "joined", reference: "take", take: null, joinedAfterMs: 23_000, startedAfterJoinMs: null }]);
  });

  it("says a guest joined a running take and started much later", () => {
    const notes = explainStarts({
      manifest: { participants: [person("host", -30, [track("h")]), person("guest", 23, [track("g", { take: 1 })])], takes: [take(1, 0, 900)] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("g", "guest", 154)],
    });
    expect(notes).toEqual([{ participantId: "guest", trackId: "g", kind: "joined", reference: "take", take: null, joinedAfterMs: 23_000, startedAfterJoinMs: 131_000 }]);
  });

  it("counts a guest who waited in the lobby from the moment they were admitted", () => {
    const notes = explainStarts({
      manifest: { participants: [person("host", -30, [track("h")]), person("guest", -20, [track("g")], { admittedAtServerMs: sec(23) })], takes: [take(1, 0, 900)] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("g", "guest", 154)],
    });
    expect(notes[0]).toMatchObject({ kind: "joined", joinedAfterMs: 23_000, startedAfterJoinMs: 131_000 });
  });

  it("proves only the join against the first recording when there are no take records", () => {
    const notes = explainStarts({
      manifest: { participants: [person("host", -30, [track("h")]), person("guest", 23, [track("g")])] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("g", "guest", 154)],
    });
    expect(notes).toEqual([{ participantId: "guest", trackId: "g", kind: "joined", reference: "first", take: null, joinedAfterMs: 23_000, startedAfterJoinMs: 131_000 }]);
  });

  it("says the reason is not recorded for a guest who was there from the start and recorded late", () => {
    const notes = explainStarts({
      manifest: { participants: [person("host", -30, [track("h")]), person("guest", -10, [track("g")])] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("g", "guest", 41)],
    });
    expect(notes).toEqual([{ participantId: "guest", trackId: "g", kind: "late", reference: "first", take: null, afterMs: 41_000 }]);
  });

  it("counts a track of the second take from that take, and names the take", () => {
    const manifest = { participants: [person("host", -30, [track("h"), track("h2", { take: 2 })]), person("guest", 700, [track("g", { take: 2 })])], takes: [take(1, 0, 600), take(2, 660, 1200)] };
    const sources = [src("h", "host", 0), src("h2", "host", 660, { segment: 2 }), src("g", "guest", 710)];
    expect(explainStarts({ manifest, originServerMs: T0, sources }).filter((note) => note.participantId === "guest")).toEqual([
      { participantId: "guest", trackId: "g", kind: "joined", reference: "take", take: 2, joinedAfterMs: 40_000, startedAfterJoinMs: 10_000 },
    ]);
    // present at the start of the second take: only the take is named
    const present = { ...manifest, participants: [manifest.participants[0] as ManifestParticipant, person("guest", 100, [track("g", { take: 2 })])] };
    expect(explainStarts({ manifest: present, originServerMs: T0, sources: [src("h", "host", 0), src("g", "guest", 661)] })).toEqual([
      { participantId: "guest", trackId: "g", kind: "laterTake", reference: "take", take: 2 },
    ]);
  });

  it("tells a recovery segment after a gap on its own, and a later part without a reason as a part", () => {
    const recovered = (startedBy?: StartReason): ReturnType<typeof explainStarts> =>
      explainStarts({
        manifest: { participants: [person("host", -30, [track("h"), track("h2", startedBy ? { segment: 2, startedBy } : { segment: 2 })])], takes: [take(1, 0, 900)] },
        originServerMs: T0,
        sources: [src("h", "host", 0, { timelineDurationMs: 100_000 }), src("h2", "host", 112, { segment: 2 })],
      });
    expect(recovered("recovery")).toEqual([{ participantId: "host", trackId: "h2", kind: "resumed", gapMs: 12_000 }]);
    expect(recovered()).toEqual([{ participantId: "host", trackId: "h2", kind: "part", gapMs: 12_000 }]);
    expect(recovered("share")).toEqual([]);
  });

  it("does not tell a host whose own tracks start seconds after the take", () => {
    const notes = explainStarts({
      manifest: { participants: [person("host", -30, [track("h", { take: 1 }), track("hv", { take: 1, kind: "camera" })]), person("guest", -20, [track("g", { take: 1 })])], takes: [take(1, 0, 600)] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("hv", "host", 3.2, { kind: "camera" }), src("g", "guest", 4.1)],
    });
    expect(START_NOTE_THRESHOLD_MS).toBeGreaterThan(4100);
    expect(notes).toEqual([]);
  });

  it("works on a manifest with none of the optional fields", () => {
    const bare = track("g");
    delete (bare as Partial<ManifestTrack>).startedBy;
    const notes = explainStarts({
      manifest: { participants: [person("host", T0 / 1000 - T0 / 1000, [track("h")]), person("guest", 0, [bare])] },
      originServerMs: T0,
      sources: [src("h", "host", 0), src("g", "guest", 0)],
    });
    expect(notes).toEqual([]);
    const late = explainStarts({ manifest: { participants: [person("host", 0, [track("h")]), person("guest", 0, [bare])] }, originServerMs: T0, sources: [src("h", "host", 0), src("g", "guest", 20)] });
    expect(late).toEqual([{ participantId: "guest", trackId: "g", kind: "late", reference: "first", take: null, afterMs: 20_000 }]);
  });
});

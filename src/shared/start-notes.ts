// Why a recording starts later than the session's first recording, told from what the session manifest proves and nothing else.
// One pure rule: the manifest and the project's source offsets in, notes out. The editor words them; the server derives them when a project is read.

import type { Manifest, ManifestParticipant, ManifestTake, ManifestTrack, TrackKind } from "./protocol.js";

/**
 * A start later than the first recording by no more than this is not worth a sentence: a recorder that begins a few seconds after
 * the take is normal (the host's own tracks, a device that needed a moment). Also the smallest gap between two parts of one kind
 * that is told in seconds.
 */
export const START_NOTE_THRESHOLD_MS = 5000;

/** What the participant's times are counted from: the start of the take their first track belongs to, or, with no take on record, the first recording of the session. */
export type StartReference = "take" | "first";

interface Anchor {
  participantId: string;
  /** The participant's earliest track: the note belongs to its row of the track table. */
  trackId: string;
}

/**
 * `joined`: the participant came in after the reference began; `startedAfterJoinMs` is the wait from joining to the first recording, null when
 * recording began at once (within the threshold). `late`: they were there, and recording began later; the manifest says nothing more.
 * `laterTake`: their first recording is in a later take than the session's first, and no join or start gap needs words.
 */
export type ParticipantStartNote = Anchor &
  (
    | { kind: "joined"; reference: StartReference; take: number | null; joinedAfterMs: number; startedAfterJoinMs: number | null }
    | { kind: "late"; reference: StartReference; take: number | null; afterMs: number }
    | { kind: "laterTake"; reference: "take"; take: number }
  );

/**
 * A later part of one kind of recording of one participant. `resumed`: the app started it again after the previous part was lost (`startedBy`
 * recovery). `part`: a later part that the manifest does not say more about. `gapMs` is the time between the end of the previous part and its start.
 */
export interface SegmentNote extends Anchor {
  kind: "resumed" | "part";
  gapMs: number;
}

export type StartNote = ParticipantStartNote | SegmentNote;

/** What the rule needs of a project source. */
export interface StartSource {
  id: string;
  participantId: string;
  kind: TrackKind;
  segment: number;
  offsetMs: number;
  timelineDurationMs: number;
}

export interface StartFacts {
  manifest: Pick<Manifest, "participants" | "takes">;
  /** Server clock instant of project time 0: the first recording. */
  originServerMs: number;
  sources: StartSource[];
}

const WITHIN_TAKE_SLACK_MS = 1000;

function takeOf(takes: ManifestTake[], track: ManifestTrack | undefined, startServerMs: number): ManifestTake | null {
  if (takes.length === 0) return null;
  if (track?.take !== undefined) return takes.find((take) => take.number === track.take) ?? null;
  // a client that did not say: the latest take that had begun by then and had not ended
  const open = takes.filter((take) => take.startedAtServerMs <= startServerMs + WITHIN_TAKE_SLACK_MS && (take.endedAtServerMs === null || startServerMs <= take.endedAtServerMs + WITHIN_TAKE_SLACK_MS));
  return open.length === 0 ? null : (open.reduce((latest, take) => (take.startedAtServerMs > latest.startedAtServerMs ? take : latest)) ?? null);
}

function participantNote(participant: ManifestParticipant, anchor: StartSource, facts: StartFacts, takes: ManifestTake[]): ParticipantStartNote | null {
  const track = participant.tracks.find((candidate) => candidate.trackId === anchor.id);
  const startServerMs = facts.originServerMs + anchor.offsetMs;
  const take = takeOf(takes, track, startServerMs);
  const reference: StartReference = take ? "take" : "first";
  const from = take ? take.startedAtServerMs : facts.originServerMs;
  const number = take && takes.length > 1 ? take.number : null;
  const base = { participantId: participant.participantId, trackId: anchor.id };
  // in the call from the moment they were let in: a guest who waited in the lobby is not counted as late for the wait
  const present = Math.max(participant.joinedAtServerMs, participant.admittedAtServerMs ?? participant.joinedAtServerMs);
  const joinedAfterMs = present - from;
  if (joinedAfterMs > START_NOTE_THRESHOLD_MS) {
    const wait = startServerMs - present;
    return { ...base, kind: "joined", reference, take: number, joinedAfterMs, startedAfterJoinMs: wait > START_NOTE_THRESHOLD_MS ? wait : null };
  }
  const afterMs = startServerMs - from;
  if (afterMs > START_NOTE_THRESHOLD_MS) return { ...base, kind: "late", reference, take: number, afterMs };
  if (take && takes.length > 1 && take.number !== takes[0]?.number) return { ...base, kind: "laterTake", reference: "take", take: take.number };
  return null;
}

/**
 * The notes of a project: per participant at most one statement about the start of their first recording (when it is later than the first
 * recording of the session by more than the threshold), and a note on every later part of one kind of their recording.
 * A manifest without takes, `startedBy` or capture events yields only what its join times and track starts prove, and often nothing.
 */
export function explainStarts(facts: StartFacts): StartNote[] {
  const takes = facts.manifest.takes ?? [];
  const notes: StartNote[] = [];
  for (const participant of facts.manifest.participants) {
    const own = facts.sources.filter((source) => source.participantId === participant.participantId);
    if (own.length === 0) continue;
    const anchor = own.reduce((first, source) => (source.offsetMs < first.offsetMs ? source : first));
    if (anchor.offsetMs > START_NOTE_THRESHOLD_MS) {
      const note = participantNote(participant, anchor, facts, takes);
      if (note) notes.push(note);
    }
    for (const kind of ["audio", "camera", "screen"] as const) {
      const parts = own.filter((source) => source.kind === kind).sort((a, b) => a.offsetMs - b.offsetMs || a.segment - b.segment);
      let previousEnd = parts[0] ? parts[0].offsetMs + parts[0].timelineDurationMs : 0;
      for (const part of parts.slice(1)) {
        const startedBy = participant.tracks.find((track) => track.trackId === part.id)?.startedBy;
        const gapMs = Math.max(0, Math.round(part.offsetMs - previousEnd));
        previousEnd = Math.max(previousEnd, part.offsetMs + part.timelineDurationMs);
        // a new screen share is an action of the participant, not a late start of anything
        if (startedBy === "share") continue;
        notes.push({ participantId: participant.participantId, trackId: part.id, kind: startedBy === "recovery" ? "resumed" : "part", gapMs });
      }
    }
  }
  return notes;
}

// How uploads are told to the person: the call-vs-upload mode as a calm status line, and the progress after a take. Pure.

import type { Manifest } from "../../shared/protocol.js";
import type { UploadMode } from "./upload-policy.js";

/** `null` when there is nothing to say (full speed, the normal state). Trickle and paused are never alarming: the data is safe on this device. */
export function uploadModeLine(mode: UploadMode, hasUnfinished: boolean): "trickle" | "paused" | null {
  if (mode === "full" || !hasUnfinished) return null;
  return mode;
}

export interface ProgressSource {
  /** Bytes the device holds for the recording. */
  total: number;
  uploaded: number;
  complete: boolean;
}

/**
 * Own upload progress over the recordings on this device: whole percent (never 100 while something is missing, never 0 once
 * some bytes arrived), or null when there is nothing to upload.
 */
export function ownProgress(recordings: readonly ProgressSource[]): { percent: number; done: boolean } | null {
  if (recordings.length === 0) return null;
  const total = recordings.reduce((sum, rec) => sum + rec.total, 0);
  const done = recordings.every((rec) => rec.complete);
  if (done) return { percent: 100, done: true };
  const uploaded = recordings.reduce((sum, rec) => sum + (rec.complete ? rec.total : Math.min(rec.uploaded, rec.total)), 0);
  const raw = total > 0 ? (uploaded / total) * 100 : 0;
  return { percent: Math.min(99, Math.max(uploaded > 0 ? 1 : 0, Math.floor(raw))), done: false };
}

export interface ParticipantUpload {
  participantId: string;
  name: string;
  /** Tracks the collector has not received completely yet. */
  receiving: number;
  /** Bytes received over all their tracks. */
  bytesReceived: number;
}

/** What the host's manifest says about who is still sending: people with tracks that are not complete on the collector. */
export function uploadsFromManifest(manifest: Manifest | null): ParticipantUpload[] {
  if (!manifest) return [];
  return manifest.participants
    .filter((participant) => participant.tracks.length > 0)
    .map((participant) => ({
      participantId: participant.participantId,
      name: participant.displayName,
      receiving: participant.tracks.filter((track) => track.status === "receiving").length,
      bytesReceived: participant.tracks.reduce((sum, track) => sum + track.bytesReceived, 0),
    }));
}

/** The names the host should know about before ending the session: whoever is still uploading. */
export function stillUploading(uploads: readonly ParticipantUpload[], ownUnfinished: boolean, ownName: string): string[] {
  const names = uploads.filter((upload) => upload.receiving > 0).map((upload) => upload.name);
  if (ownUnfinished && !names.includes(ownName)) names.push(ownName);
  return names;
}

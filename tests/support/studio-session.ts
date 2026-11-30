// Studio tracks for a synthetic session on disk (ADR 0001, D17): each is a 1280 x 720 recording of variable frame rate that starts some time
// after the camera of the same person, as the recorders produce them.

import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Manifest, StudioId } from "../../src/shared/protocol.js";

const run = promisify(execFile);

export interface StudioSegmentSpec {
  /** Start, in ms after the camera of the person started. */
  afterMs: number;
  durationSec: number;
  seat: number;
  /** A picture to show (a camera-like still): the segment is this picture looped; default a test pattern of a colour of its own. */
  picture?: string;
}

export interface StudioPerson {
  /** Index of the participant in the session. */
  person: number;
  segments: StudioSegmentSpec[];
}

/** Adds the studio tracks to the manifest of a session made by `makeSyntheticSession`; the studio files go beside the camera files. */
export async function addStudioTracks(options: { sessionId: string; storageDir: string; studio: StudioId; people: StudioPerson[] }): Promise<void> {
  const dir = path.join(options.storageDir, "session", options.sessionId);
  const manifestFile = path.join(dir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Manifest;
  for (const spec of options.people) {
    const participant = manifest.participants[spec.person];
    if (!participant) throw new Error(`no participant ${spec.person}`);
    const camera = participant.tracks.find((track) => track.kind === "camera");
    if (!camera) throw new Error(`participant ${spec.person} has no camera`);
    for (const [index, segment] of spec.segments.entries()) {
      const file = index === 0 ? "studio.webm" : `studio-${index + 1}.webm`;
      const colour = ["0x2a6f97", "0x7a9e3d", "0xb5651d"][(spec.person + index) % 3];
      const source = segment.picture
        ? ["-loop", "1", "-framerate", "25", "-t", String(segment.durationSec), "-i", segment.picture, "-vf", "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,select='lt(random(1),0.45)'"]
        : ["-f", "lavfi", "-i", `testsrc2=s=1280x720:r=25:d=${segment.durationSec},drawbox=x=0:y=0:w=iw:h=24:color=${colour}:t=fill,select='lt(random(1),0.45)'`];
      // roughly 11 frames per second at random instants: the variable frame rate of a studio recording under load
      await run("ffmpeg", ["-v", "error", ...source, "-fps_mode", "vfr", "-an", "-c:v", "libvpx", "-b:v", "1M", "-g", "10", "-y", path.join(dir, participant.participantId, file)]);
      const startMs = segment.afterMs;
      participant.tracks.push({
        ...camera,
        trackId: `${participant.participantId}-studio-${String(index + 1).padStart(4, "0")}`,
        kind: "studio",
        segment: index + 1,
        file,
        mime: "video/webm;codecs=vp8",
        status: "ok",
        durationSec: segment.durationSec,
        startClientMs: camera.startClientMs + startMs,
        startServerMsEstimated: camera.startServerMsEstimated + startMs,
        endClientMs: camera.startClientMs + startMs + segment.durationSec * 1000,
        endReason: index === spec.segments.length - 1 ? "stopped" : "trackEnded",
        studio: { id: options.studio, seat: segment.seat },
      });
    }
  }
  await writeFile(manifestFile, JSON.stringify(manifest, null, 2));
}

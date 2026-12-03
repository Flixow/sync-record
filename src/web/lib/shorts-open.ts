// The contract between the shorts board (`clips-panel.ts`, the middle column) and the preview column (`stage.ts`, `project-view.ts`):
// what the board tells the right column about the short that is open. The right column draws only from this; it never reads the clip list.

import type { Range } from "../../shared/edl.js";
import type { JobRecord } from "../../shared/project.js";
import type { ClipRequest } from "../views/stage.js";
import type { ShortState } from "./shorts-model.js";

/** The rendered file of an open short that has one on the server. */
export interface OpenFile {
  /** The URL for a `<video>`/`<audio>` element (`api.mediaUrl` plus a version, so a new render is not taken from the cache). */
  url: string;
  /** The URL of the caption sidecar (`.srt`) when the render wrote one, else null. */
  srtUrl: string | null;
  /** A sensible file names for the downloads. */
  downloadName: string;
  srtName: string;
  bytes: number;
  durationMs: number;
  createdAtMs: number;
  /** The format is audio only (an `<audio>` element, no picture, no live preview). */
  audio: boolean;
}

export interface OpenShort {
  /** The short's id (a proposal's or an approved short's). */
  id: string;
  name: string;
  /** "proposal": not approved yet (no render exists); the others are the states of an approved short. */
  state: ShortState | "proposal";
  /** What the live preview draws: the excerpts, the words, the hook, the caption style and every effect (`PreviewEffects`, with the new options). */
  request: ClipRequest;
  /** The excerpts of the short on the project timeline (ms), in playing order; the transcript highlights them. */
  fragments: Range[];
  /**
   * Moves the start or the end of the fragment nearest to `atMs` (a transcript word picked by the person: its start for "s", its end for "e")
   * to that moment, saves the short and redraws the preview. Returns null on success, else a sentence for the person (in the page's language)
   * saying why it was refused (a start after the end, a fragment shorter than the minimum, …).
   */
  setEdge(edge: "s" | "e", atMs: number): string | null;
  /** The short's format is audio only (no picture, so no live preview picture); absent: a video short. `file.audio` says the same of the rendered file. */
  audio?: boolean;
  /** The file that plays in "File" mode; null when there is none (never rendered, or the file is gone: state "deleted"). */
  file: OpenFile | null;
  /** The settings changed after the render the file comes from. */
  changed: boolean;
  /** The render job that is queued or running for this short, if any. */
  job: JobRecord | undefined;
  /** "Render again" from the preview column: starts the render with the settings of now (same as the footer button of the editor). */
  render(): void;
  /** The time a render takes now, ms, rounded as the page says it; used in "Render again · about 0:25". */
  estimateMs: number;
}

/** What the transcript column needs to edit the range of the open short (`transcript-panel.ts` draws it; null: no short is open). */
export interface RangeTarget {
  id: string;
  name: string;
  fragments: Range[];
  setEdge: OpenShort["setEdge"];
}

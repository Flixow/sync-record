import type { StartNote } from "../../shared/start-notes.js";
import { t } from "../i18n/index.js";
import { formatDuration } from "./storage-math.js";

const clock = (ms: number): string => formatDuration(ms / 1000);

/** A note about the start of a participant's first recording (as opposed to a later part of one kind of recording). */
export const isStartOfParticipant = (note: StartNote): boolean => note.kind !== "resumed" && note.kind !== "part";

/** The words of one note: what the manifest proves, in the editor's time format. */
export function startNoteText(note: StartNote): string {
  switch (note.kind) {
    case "joined": {
      const ref = referenceText(note.reference, note.take);
      return note.startedAfterJoinMs === null ? t("start.joinedAtOnce", { join: clock(note.joinedAfterMs), ref }) : t("start.joined", { join: clock(note.joinedAfterMs), wait: clock(note.startedAfterJoinMs), ref });
    }
    case "late":
      return t("start.late", { after: clock(note.afterMs), ref: referenceText(note.reference, note.take) });
    case "laterTake":
      return t("start.laterTake", { take: note.take });
    case "resumed":
      return note.gapMs < 1000 ? t("start.resumedNow") : t("start.resumed", { gap: clock(note.gapMs) });
    case "part":
      return note.gapMs < 1000 ? t("start.partNow") : t("start.part", { gap: clock(note.gapMs) });
  }
}

function referenceText(reference: "take" | "first", take: number | null): string {
  if (reference === "first") return t("start.ref.first");
  return take === null ? t("start.ref.take") : t("start.ref.takeN", { take });
}

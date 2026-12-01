import type { Room } from "../lib/room.js";
import type { LeaveWarning } from "../lib/not-recording.js";
import { stillUploading } from "../lib/upload-view-model.js";
import { t } from "../i18n/index.js";

/** The host's warning that nothing, or only a few seconds, was recorded; the empty string when there is none. */
export function leaveWarningText(warning: LeaveWarning | null): string {
  if (warning === null) return "";
  return warning.kind === "nothing" ? t("leave.nothingRecorded") : t("leave.fewSeconds", { seconds: warning.seconds });
}

/** "End session for everyone": the host's final action, after a confirmation that names the uploads that are still running and says when nothing was recorded. */
export function confirmEndSession(room: Room): void {
  const uploading = stillUploading(room.uploads, room.unfinishedRecordings.length > 0, room.creds.name);
  const warning = leaveWarningText(room.leaveWarning);
  const hint = uploading.length > 0 ? `\n\n${t("end.uploading", { names: uploading.join(", ") })}` : "";
  if (confirm((warning ? `${warning}\n\n` : "") + t("rec.endConfirm") + hint)) void room.endSession();
}

import type { Room } from "../lib/room.js";
import { stillUploading } from "../lib/upload-view-model.js";
import { t } from "../i18n/index.js";

/** "End session for everyone": the host's final action, after a confirmation that names the uploads that are still running. */
export function confirmEndSession(room: Room): void {
  const uploading = stillUploading(room.uploads, room.unfinishedRecordings.length > 0, room.creds.name);
  const hint = uploading.length > 0 ? `\n\n${t("end.uploading", { names: uploading.join(", ") })}` : "";
  if (confirm(t("rec.endConfirm") + hint)) void room.endSession();
}

import { h } from "../lib/dom.js";
import type { Room } from "../lib/room.js";
import { ownProgress } from "../lib/upload-view-model.js";
import { t } from "../i18n/index.js";

/**
 * What a participant sees instead of the conversation when they are not in the room: waiting in the lobby, removed by the host,
 * or having left. One card, three states; the controls are created once.
 */
export function membershipCard(room: Room): { el: HTMLElement; update: () => void } {
  const title = h("h2", { "data-testid": "membership-title" });
  const body = h("p", { "data-testid": "membership-body" });
  const progress = h("p", { class: "hint", role: "status", "data-testid": "membership-upload" });
  const leaveLobby = h("button", { type: "button", class: "btn", "data-testid": "lobby-leave", onclick: () => void room.leaveLobby() }, t("lobby.leave"));
  const rejoin = h("button", { type: "button", class: "btn btn-primary btn-large", "data-testid": "rejoin", onclick: () => void room.rejoin() }, t("left.rejoin"));
  const stack = h("div", { class: "stack" }, body, progress, leaveLobby, rejoin);
  const el = h("section", { class: "card membership", role: "region", "aria-labelledby": "membership-heading" }, title, stack);
  title.id = "membership-heading";

  function update(): void {
    const status = room.session.status;
    el.hidden = status === "active";
    el.dataset.state = status;
    if (el.hidden) return;
    const mine = ownProgress(room.recordings.map((rec) => ({ total: rec.totalBytes, uploaded: rec.meta.complete ? rec.totalBytes : room.uploader.statusOf(rec).uploaded, complete: rec.meta.complete })));
    title.textContent = t(status === "waiting" ? "lobby.title" : status === "removed" ? "removed.title" : "left.title");
    body.textContent = t(status === "waiting" ? "lobby.body" : status === "removed" ? "removed.body" : "left.body");
    leaveLobby.hidden = status !== "waiting";
    rejoin.hidden = status !== "left" || room.ended;
    progress.hidden = status === "waiting";
    if (status === "removed") progress.textContent = mine === null ? t("removed.nothing") : mine.done ? t("removed.done") : t("removed.uploading", { percent: mine.percent });
    else if (status === "left") progress.textContent = mine === null ? "" : mine.done ? t("removed.done") : t("removed.uploading", { percent: mine.percent });
  }

  return { el, update };
}

/** The short notice on a device that is not recorded (ADR D7): one line, no setup, no take. */
export function callOnlyNotice(): HTMLElement {
  return h("div", { class: "banner banner-info", role: "status", "data-testid": "call-only-notice" }, h("strong", {}, t("callOnly.title")), h("p", {}, t("callOnly.body")));
}

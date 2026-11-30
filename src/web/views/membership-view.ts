import { h } from "../lib/dom.js";
import type { Room } from "../lib/room.js";
import { membershipModel } from "../lib/membership-model.js";
import { ownProgress } from "../lib/upload-view-model.js";
import { t } from "../i18n/index.js";

/**
 * What a participant sees instead of the conversation when they are not in the room: waiting in the lobby, left the waiting room,
 * not let in, removed, left, or the session is over. One card, one wording per state (see `membership-model.ts`); the controls are
 * created once.
 */
export function membershipCard(room: Room): { el: HTMLElement; update: () => void; deviceSlot: HTMLElement } {
  const title = h("h2", { "data-testid": "membership-title" });
  const body = h("p", { "data-testid": "membership-body" });
  const progress = h("p", { class: "hint", role: "status", "data-testid": "membership-upload" });
  const leaveLobby = h("button", { type: "button", class: "btn", "data-testid": "lobby-leave", onclick: () => confirmLeaveLobby() }, t("lobby.leave"));
  const rejoin = h("button", { type: "button", class: "btn btn-primary btn-large", "data-testid": "rejoin", onclick: () => void room.rejoin() }, t("left.rejoin"));
  const askAgain = h(
    "button",
    {
      type: "button",
      class: "btn btn-primary btn-large",
      "data-testid": "ask-again",
      onclick: () =>
        void room.askToJoinAgain().then((joined) => {
          if (joined) location.reload(); // the new participant is stored: the page loads the room again with it
        }),
    },
    t("lobbyLeft.again"),
  );
  // The camera and microphone check stays open while somebody waits to be let in; the room view puts the device panel here.
  const deviceSlot = h("div", { "data-testid": "lobby-devices" });
  const stack = h("div", { class: "stack" }, body, deviceSlot, progress, leaveLobby, rejoin, askAgain);
  const el = h("section", { class: "card membership", role: "region", "aria-labelledby": "membership-heading" }, title, stack);
  title.id = "membership-heading";

  function confirmLeaveLobby(): void {
    if (confirm(t("lobby.leaveConfirm"))) void room.leaveLobby();
  }

  function update(): void {
    const status = room.session.status;
    el.hidden = status === "active";
    if (status === "active") return;
    el.dataset.state = status;
    const mine = ownProgress(room.recordings.map((rec) => ({ total: rec.totalBytes, uploaded: rec.meta.complete ? rec.totalBytes : room.uploader.statusOf(rec).uploaded, complete: rec.meta.complete })));
    const model = membershipModel({ status, admitted: room.session.admitted, ended: room.ended, recorded: mine !== null });
    el.dataset.kind = model.kind;
    title.textContent = t(model.title);
    body.textContent = t(model.body);
    deviceSlot.hidden = model.kind !== "lobby";
    leaveLobby.hidden = !model.leaveLobby;
    rejoin.hidden = !model.rejoin;
    askAgain.hidden = !model.askAgain;
    progress.hidden = !model.upload;
    if (model.upload) progress.textContent = mine === null ? (model.kind === "removed" ? t("removed.nothing") : "") : mine.done ? t("removed.done") : t("removed.uploading", { percent: mine.percent });
  }

  return { el, update, deviceSlot };
}

/** The short notice on a device that is not recorded (ADR D7): one line, no setup, no take. */
export function callOnlyNotice(): HTMLElement {
  return h("div", { class: "banner banner-info", role: "status", "data-testid": "call-only-notice" }, h("strong", {}, t("callOnly.title")), h("p", {}, t("callOnly.body")));
}

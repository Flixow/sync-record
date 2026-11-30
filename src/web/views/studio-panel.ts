import { STUDIO_IDS, type StudioId } from "../../shared/protocol.js";
import { h } from "../lib/dom.js";
import type { Room } from "../lib/room.js";
import { seatNumbers, seatThumbUrl } from "../lib/studio-assets.js";
import { t } from "../i18n/index.js";

export interface StudioPanel {
  el: HTMLElement;
  update: () => void;
}

/** One choice of a radio group: a button that carries `role="radio"` and `aria-checked`, with a picture that is decoration. */
function choice(testId: string, onpick: () => void): { button: HTMLButtonElement; picture: HTMLImageElement; text: HTMLSpanElement } {
  const picture = h("img", { class: "studio-thumb", alt: "", width: 96, height: 54, loading: "lazy", decoding: "async" });
  const text = h("span", { class: "studio-choice-text" });
  const button = h("button", { type: "button", class: "menu-item studio-choice", role: "radio", "aria-checked": "false", "data-testid": testId, onclick: onpick }, picture, text);
  return { button, picture, text };
}

/**
 * The content of the Studio popover. The host picks the studio of the session (or none: plain tiles); everybody, host included,
 * picks a seat. Both are radio groups, so assistive technology reads the state. A seat held by somebody else is disabled and the
 * label says who holds it; the server has the last word (a refused pick comes back as a notice).
 */
export function studioPanel(room: Room): StudioPanel {
  const noneChoice = h("button", { type: "button", class: "menu-item studio-choice", role: "radio", "aria-checked": "false", "data-testid": "studio-none", onclick: () => void room.setStudio(null) }, h("span", { class: "studio-choice-text" }, t("studio.none")));
  const studioChoices = new Map<StudioId, ReturnType<typeof choice>>();
  for (const id of STUDIO_IDS) {
    const item = choice(`studio-${id}`, () => void room.setStudio(id));
    item.text.textContent = t(`studio.name.${id}`);
    item.picture.src = seatThumbUrl(id, 0) ?? "";
    studioChoices.set(id, item);
  }
  const hostGroup = h("div", { class: "studio-group", role: "radiogroup", "aria-label": t("studio.host.heading"), "data-testid": "studio-host-group" }, noneChoice, ...[...studioChoices.values()].map((item) => item.button));
  const hostSection = h("section", { class: "studio-section" }, h("h3", {}, t("studio.host.heading")), h("p", { class: "hint" }, t("studio.host.hint")), hostGroup);

  const seatChoices = seatNumbers.map((seat) => ({ seat, ...choice(`studio-seat-${seat + 1}`, () => void room.pickSeat(seat)) }));
  const seatGroup = h("div", { class: "studio-group studio-seats", role: "radiogroup", "aria-label": t("studio.seat.heading"), "data-testid": "studio-seat-group" }, ...seatChoices.map((item) => item.button));
  const seatNote = h("p", { class: "hint", "data-testid": "studio-seat-note" });
  const seatSection = h("section", { class: "studio-section" }, h("h3", {}, t("studio.seat.heading")), seatNote, seatGroup);

  const state = h("p", { class: "hint", role: "status", "data-testid": "studio-state" });
  const retry = h("button", { type: "button", class: "btn", "data-testid": "studio-retry", onclick: () => room.retryStudio() }, t("studio.retry"));
  const el = h("div", { class: "studio-panel", "data-testid": "studio-panel" }, hostSection, seatSection, state, retry);

  function update(): void {
    const studio = room.session.settings.studio;
    hostSection.hidden = !room.isHost;
    noneChoice.setAttribute("aria-checked", String(studio === null));
    for (const [id, item] of studioChoices) item.button.setAttribute("aria-checked", String(studio === id));

    seatSection.hidden = studio === null && !room.isHost;
    seatGroup.hidden = studio === null;
    seatNote.hidden = studio !== null;
    seatNote.textContent = room.isHost ? t("studio.hostFirst") : t("studio.waitingForHost");
    const mine = room.mySeat;
    for (const item of seatChoices) {
      const holder = room.roster.find((entry) => entry.seat === item.seat && entry.participantId !== room.creds.participantId && entry.status === "active");
      const yours = item.seat === mine;
      const n = item.seat + 1;
      const label = yours ? t("studio.seat.yours", { n }) : holder ? t("studio.seat.takenBy", { n, name: holder.name }) : t("studio.seat.label", { n });
      item.text.textContent = label;
      item.button.setAttribute("aria-label", label);
      item.button.setAttribute("aria-checked", String(yours));
      item.button.disabled = holder !== undefined;
      if (studio !== null) item.picture.src = seatThumbUrl(studio, item.seat) ?? "";
    }

    const info = room.studioState;
    let line = "";
    let fallbackLine: string | null;
    if (studio !== null) {
      if (!info.available) line = t("studio.unsupported");
      else if (info.fallback && (fallbackLine = room.fallbackText("self", info.fallback, room.mode !== "recorded", ""))) line = fallbackLine;
      else if (!room.studioChoice) line = t("studio.state.noCamera");
      else line = t(info.running ? "studio.state.on" : "studio.state.loading");
    }
    state.textContent = line;
    // The last reading of the studio worker, for the load measurements (tests/e2e/studio-load.spec.ts); not shown to anybody.
    state.dataset.level = info.fallback?.level ?? "full";
    state.dataset.running = String(info.running);
    const stats = info.stats;
    if (stats) Object.assign(state.dataset, { segMs: stats.segMsAvg.toFixed(1), segMsMax: stats.segMsMax.toFixed(1), drawMs: stats.drawMsAvg.toFixed(1), emitMs: stats.emitMsAvg.toFixed(1), busy: stats.workerBusy.toFixed(2), framesIn: String(stats.framesIn), framesOut: String(stats.framesOut), gapDropped: String(stats.gapDropped), wallMs: String(Math.round(stats.wallMs)) });
    state.hidden = line === "";
    retry.hidden = info.fallback === null;
  }

  update();
  return { el, update };
}

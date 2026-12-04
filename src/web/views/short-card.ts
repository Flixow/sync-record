// One card of the shorts list: a small phone-shaped thumbnail, the name, the length and where it starts, and one state. A card is one element for as
// long as its short is on the list: its parts are rebuilt when their data changes, and the live ones (stage, percent, the wait) are patched in place.

import { h } from "../lib/dom.js";
import { t, type MessageKey } from "../i18n/index.js";
import type { ShortState } from "../lib/shorts-model.js";

export type CardState = ShortState | "proposal";

/** What a card shows of a job that is waiting or running. `fill` is 0 to 100 and null while the server cannot say how far it is. */
export interface CardLive {
  mode: "queued" | "rendering";
  stage: string;
  detail: string;
  fill: number | null;
}

export interface CardData {
  kind: "proposal" | "saved";
  id: string;
  state: CardState;
  name: string;
  meta: string;
  start: number;
  end: number;
  segments: number;
  list: string | null;
  /** The proposal's reason, in a sentence. */
  why: string | null;
  outdated: string | null;
  changed: boolean;
  open: boolean;
  letter: string;
  hookOn: boolean;
  captionsOn: boolean;
  live: CardLive | null;
}

export interface CardHandlers {
  open(id: string): void;
  keep(id: string): void;
  discard(id: string): void;
}

export interface CardHandle {
  el: HTMLElement;
  patch(data: CardData): void;
}

export const STATE_LABEL: Record<CardState, MessageKey> = {
  proposal: "sb.state.proposal",
  approved: "sb.state.approved",
  queued: "sb.state.queued",
  rendering: "sb.state.rendering",
  done: "sb.state.done",
  deleted: "sb.state.deleted",
  failed: "sb.state.failed",
};

export interface BarHandle {
  el: HTMLElement;
  /** `fill` in percent, or null for a bar that moves back and forth because the server cannot say how far the work is. */
  set(fill: number | null): void;
}

export function barOf(testId?: string): BarHandle {
  const inner = h("i");
  const el = h("div", { class: "sb-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "data-testid": testId }, inner);
  return {
    el,
    set(fill) {
      if (fill === null) {
        el.setAttribute("data-ind", "");
        el.removeAttribute("aria-valuenow");
        inner.style.width = "";
      } else {
        el.removeAttribute("data-ind");
        el.setAttribute("aria-valuenow", String(Math.round(fill)));
        inner.style.width = `${Math.max(0, Math.min(100, fill))}%`;
      }
    },
  };
}

export function shortCard(handlers: CardHandlers): CardHandle {
  const el = h("div", { class: "sb-card", role: "button", tabindex: "0", "data-testid": "pj-cl-card" });
  let current: CardData | null = null;
  let structure = "";
  let live: { stage?: HTMLElement; detail?: HTMLElement; bar?: BarHandle; fill?: HTMLElement; pct?: HTMLElement } = {};

  el.addEventListener("click", () => {
    if (current) handlers.open(current.id);
  });
  el.addEventListener("keydown", (event) => {
    if (event.target !== el || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    if (current) handlers.open(current.id);
  });

  function build(data: CardData): void {
    live = {};
    const thumb = h("span", { class: "sb-thumb", "aria-hidden": "true" }, h("span", { class: "av" }, data.letter));
    if (data.hookOn) thumb.append(h("span", { class: "hk" }));
    if (data.captionsOn) thumb.append(h("span", { class: "cp" }));
    if (data.state === "deleted" || data.state === "failed") thumb.append(h("span", { class: "x" }, "!"));
    const body = h("span", { class: "sb-card-body" }, h("span", { class: "sb-card-title", "data-testid": "pj-cl-card-name" }, data.name), h("span", { class: "sb-card-meta" }, data.meta));
    if (data.why) body.append(h("span", { class: "sb-card-why", "data-testid": "pj-cl-card-why" }, data.why));
    if (data.outdated) body.append(h("span", { class: "sb-card-why", "data-testid": "pj-cl-outdated" }, data.outdated));
    const pill = (state: CardState): HTMLElement => h("span", { class: "sb-pill", "data-s": state, "data-testid": "pj-cl-card-state" }, t(STATE_LABEL[state]));
    if (data.live?.mode === "rendering") {
      live.fill = h("span", { class: "fill" });
      live.pct = h("span", { class: "pct" });
      thumb.append(live.fill, live.pct);
      live.stage = h("span", {});
      live.bar = barOf();
      body.append(h("span", { class: "sb-card-stage" }, h("span", { class: "sb-spin", "aria-hidden": "true" }), live.stage), live.bar.el);
    } else if (data.live?.mode === "queued") {
      live.detail = h("span", { class: "sb-card-detail" });
      body.append(h("span", { class: "sb-card-stage" }, pill("queued"), live.detail));
    } else if (data.kind === "saved") {
      body.append(h("span", { class: "sb-card-row" }, pill(data.state), data.changed ? h("span", { class: "sb-card-changed", "data-testid": "pj-cl-changed" }, t("sb.card.changed")) : null));
    } else {
      body.append(h("span", { class: "sb-card-row" }, pill("proposal")));
      body.append(
        h(
          "span",
          { class: "sb-card-acts" },
          h("button", { type: "button", class: "btn btn-primary btn-small", "data-testid": "pj-cl-save", onclick: (event: Event) => { event.stopPropagation(); handlers.keep(data.id); } }, t("sb.keep")),
          h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-discard", onclick: (event: Event) => { event.stopPropagation(); handlers.discard(data.id); } }, t("pj.cl.discard")),
        ),
      );
    }
    el.replaceChildren(thumb, body);
  }

  function patchLive(data: CardData): void {
    const state = data.live;
    if (!state) return;
    if (live.stage && live.stage.textContent !== state.stage) live.stage.textContent = state.stage;
    if (live.detail && live.detail.textContent !== state.detail) live.detail.textContent = state.detail;
    live.bar?.set(state.fill);
    if (live.fill) live.fill.style.height = `${state.fill ?? 0}%`;
    if (live.pct) live.pct.textContent = state.fill === null ? "" : `${Math.round(state.fill)}%`;
  }

  return {
    el,
    patch(data) {
      current = data;
      el.setAttribute("aria-current", data.open ? "true" : "false");
      el.dataset.s = data.state;
      el.dataset.id = data.id;
      el.dataset.kind = data.kind;
      el.dataset.start = String(data.start);
      el.dataset.end = String(data.end);
      el.dataset.segments = String(data.segments);
      if (data.list) el.dataset.list = data.list;
      else delete el.dataset.list;
      el.setAttribute("aria-label", data.name);
      const next = JSON.stringify([data.kind, data.id, data.state, data.name, data.meta, data.why, data.outdated, data.changed, data.letter, data.hookOn, data.captionsOn, data.live?.mode ?? null]);
      if (next !== structure) {
        structure = next;
        build(data);
      }
      patchLive(data);
    },
  };
}

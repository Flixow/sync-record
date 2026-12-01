import { h, setChildren } from "../lib/dom.js";
import type { ProjectState } from "../lib/project-api.js";
import { HOOKS_KEPT_MAX, isStale, type KeptInfo, type ModelPlace, type ModelPlaceView, type ResultUse } from "../../shared/model-results.js";
import { getLang, t, type MessageKey } from "../i18n/index.js";

/** The four places of post-production where the language model can be asked. */
export type ModelUse = ModelPlace;

export interface ModelControlActions {
  /** The person's choice between the kept model result and the rules' result. No request to the model. */
  onUse(use: ResultUse): void;
  /** The person threw the kept model result away. */
  onDiscard(): void;
}

export interface ModelControl {
  /** The button, the estimate of one click and the kept result with its way back. */
  el: HTMLElement;
  /** What the server has: no model disables the button with the reason; a remote one says where the text goes. */
  configure(settings: ProjectState["settings"]): void;
  /** Whether the step has what the request needs (a transcript, a picked frame) and whether a request is already running. */
  allow(ready: boolean, busy: boolean): void;
  /** What the server says about this place: the estimate of the next click and the kept answer. Null: not known yet (the button stays off: no click without an estimate). */
  show(view: ModelPlaceView | null): void;
}

/** A price in USD for the page's language: two decimals, "under 0.01" for less than a cent. */
function usd(amount: number): string {
  return amount < 0.005 ? t("model.cheap") : new Intl.NumberFormat(getLang(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
}

/** A moment of the past for the page's language: date and time. */
export const formatWhen = (ms: number): string => new Date(ms).toLocaleString(getLang(), { dateStyle: "medium", timeStyle: "short" });

/** What the episode did to a kept answer, in words; null when nothing changed. Counts are the answer's own items. */
export function stalenessText(place: ModelPlace, kept: KeptInfo): string | null {
  const s = kept.staleness;
  if (!isStale(s)) return null;
  const lost = s.total - s.fits;
  const parts: string[] = [];
  if (s.transcriptChanged) parts.push(t("model.stale.transcript"));
  else if (s.edited) parts.push(t("model.stale.edited"));
  if (place === "chapters") parts.push(lost > 0 || s.added > 0 ? t("model.stale.chapters.moved", { fits: s.fits, total: s.total, lost, added: s.added }) : t("model.stale.chapters.fits", { total: s.total }));
  else if (place === "scenes") parts.push(lost > 0 || s.added > 0 ? t("model.stale.scenes.moved", { fits: s.fits, total: s.total, lost, added: s.added }) : t("model.stale.scenes.fits", { total: s.total }));
  else if (place === "draft") parts.push(s.basisChanged ? t("model.stale.draft.changed") : t("model.stale.draft.same"));
  else parts.push(s.basisChanged ? t("model.stale.hooks.changed") : t("model.stale.hooks.same"));
  parts.push(t("model.stale.notAsked"));
  return parts.join(" ");
}

/**
 * The one kind of control that can reach the language model: a button that names it, off by default, with what is sent, the estimate of
 * one click (computed by the server for the request as it would be sent now) and that one click is one request. Below it, what the model
 * made before and kept: said in words with its time, the way back to the rules' result and to the model's again, and the one action
 * that throws it away. Nothing else in the editor calls the model.
 */
export function modelControl(use: ModelUse, testId: string, onAsk: () => void, actions: ModelControlActions): ModelControl {
  let configured = false;
  let ready = false;
  let busy = false;
  let view: ModelPlaceView | null = null;
  let confirming = false;
  const button = h("button", { type: "button", class: "btn btn-small", "data-testid": testId, disabled: true, onclick: onAsk }, t(`model.ask.${use}` as MessageKey));
  const hint = h("p", { class: "hint ex-hint", "data-testid": `${testId}-hint` });
  const info = h("div", { class: "stack", "data-testid": `${testId}-info` });
  const keptHost = h("div", { class: "stack", "data-testid": `${testId}-kept` });
  const sync = (): void => {
    // no click without the estimate in front of the person: the button waits for the server's figures
    button.disabled = !configured || !ready || busy || view === null || view.offer.estimate === null;
  };

  /** The estimate, in the same wording pattern as the shorts control, and what a click would replace. */
  function paintOffer(): void {
    const offer = view?.offer;
    if (!configured || !offer || offer.estimate === null) {
      setChildren(info);
      return;
    }
    const estimate = offer.estimate;
    const tokens = estimate.inputTokens.toLocaleString(getLang());
    const model = offer.model ?? "";
    // a price the host set or the code knows is shown whatever the address; without one, a model on this machine has no per-call price
    const cost = estimate.usdTypical !== null && estimate.usdMax !== null ? t("model.cost", { typical: usd(estimate.usdTypical), max: usd(estimate.usdMax), model }) : offer.local ? t("model.cost.local", { model, tokens }) : t("model.cost.tokens", { model, tokens });
    setChildren(
      info,
      h("p", { class: "hint", "data-testid": `${testId}-cost`, "data-usd-typical": String(estimate.usdTypical ?? ""), "data-usd-max": String(estimate.usdMax ?? "") }, cost),
      offer.replaces ? h("p", { class: "hint", "data-testid": `${testId}-replaces` }, t("model.replaces", { when: formatWhen(offer.replaces.createdAtMs) })) : null,
      // the ideas of a frame are kept for a bounded number of frames: said before a click can push an older frame out
      use === "hooks" ? h("p", { class: "hint", "data-testid": `${testId}-bound` }, t("model.bound.hooks", { max: HOOKS_KEPT_MAX })) : null,
    );
  }

  /** The kept answer: that the model made it and when, the staleness, the way back and again, and the explicit throw-away. */
  function paintKept(): void {
    const kept = view?.kept ?? null;
    if (kept === null) {
      confirming = false;
      setChildren(keptHost);
      return;
    }
    const stale = stalenessText(use, kept);
    const showing = kept.use === "model";
    const back = h("button", { type: "button", class: "btn btn-small", "data-testid": `${testId}-switch`, "data-to": showing ? "rules" : "model", onclick: () => actions.onUse(showing ? "rules" : "model") }, t(showing ? "model.use.rules" : "model.use.model"));
    const drop = confirming
      ? h(
          "span",
          { class: "row", "data-testid": `${testId}-discard-confirm` },
          h("span", { class: "hint" }, t("model.discard.sure")),
          h("button", { type: "button", class: "btn btn-small", "data-testid": `${testId}-discard-yes`, onclick: () => { confirming = false; actions.onDiscard(); } }, t("model.discard.yes")),
          h("button", { type: "button", class: "btn btn-small", "data-testid": `${testId}-discard-no`, onclick: () => { confirming = false; paintKept(); } }, t("model.discard.no")),
        )
      : h("button", { type: "button", class: "btn btn-small", "data-testid": `${testId}-discard`, onclick: () => { confirming = true; paintKept(); } }, t("model.discard"));
    setChildren(
      keptHost,
      h("p", { class: "hint", "data-testid": `${testId}-made`, "data-showing": kept.use }, t(showing ? "model.made.shown" : "model.made.hidden", { when: formatWhen(kept.createdAtMs) })),
      stale === null ? null : h("p", { class: "hint model-stale", "data-testid": `${testId}-stale`, "data-edited": String(kept.staleness.edited), "data-transcript": String(kept.staleness.transcriptChanged), "data-fits": String(kept.staleness.fits), "data-total": String(kept.staleness.total) }, stale),
      h("div", { class: "row" }, back, drop),
    );
  }

  return {
    el: h("div", { class: "stack model-control" }, h("div", { class: "row" }, button), hint, info, keptHost),
    configure(settings) {
      configured = settings.llm;
      hint.textContent = configured ? `${t(`model.sent.${use}` as MessageKey)} ${t(settings.llmRemote ? "model.where.remote" : "model.where.local")} ${t("model.oneClick")}` : t("model.none");
      hint.dataset.state = configured ? "on" : "none";
      paintOffer();
      sync();
    },
    allow(isReady, isBusy) {
      ready = isReady;
      busy = isBusy;
      sync();
    },
    show(next) {
      view = next;
      paintOffer();
      paintKept();
      sync();
    },
  };
}

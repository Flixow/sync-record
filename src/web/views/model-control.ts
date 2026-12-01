import { h } from "../lib/dom.js";
import type { ProjectState } from "../lib/project-api.js";
import { t, type MessageKey } from "../i18n/index.js";

/** The four places of post-production where the language model can be asked. */
export type ModelUse = "chapters" | "draft" | "hooks" | "scenes";

export interface ModelControl {
  /** The button and what one click sends. */
  el: HTMLElement;
  /** What the server has: no model disables the button with the reason; a remote one says where the text goes. */
  configure(settings: ProjectState["settings"]): void;
  /** Whether the step has what the request needs (a transcript, a picked frame) and whether a request is already running. */
  allow(ready: boolean, busy: boolean): void;
}

/**
 * The one kind of control that can reach the language model: a button that names it, off by default, with what is sent and
 * that one click is one request. Nothing else in the editor calls the model.
 */
export function modelControl(use: ModelUse, testId: string, onAsk: () => void): ModelControl {
  let configured = false;
  let ready = false;
  let busy = false;
  const button = h("button", { type: "button", class: "btn btn-small", "data-testid": testId, disabled: true, onclick: onAsk }, t(`model.ask.${use}` as MessageKey));
  const hint = h("p", { class: "hint ex-hint", "data-testid": `${testId}-hint` });
  const sync = (): void => {
    button.disabled = !configured || !ready || busy;
  };
  return {
    el: h("div", { class: "stack model-control" }, h("div", { class: "row" }, button), hint),
    configure(settings) {
      configured = settings.llm;
      hint.textContent = configured ? `${t(`model.sent.${use}` as MessageKey)} ${t(settings.llmRemote ? "model.where.remote" : "model.where.local")} ${t("model.oneClick")}` : t("model.none");
      hint.dataset.state = configured ? "on" : "none";
      sync();
    },
    allow(isReady, isBusy) {
      ready = isReady;
      busy = isBusy;
      sync();
    },
  };
}

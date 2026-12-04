// A short message at the bottom right of the page with up to a few actions ("Undo"), gone after a while or when closed. The stack is one
// element on the page, so a message outlives the step that raised it. Nothing else in the page uses it yet: the shorts board does.

import { h } from "../lib/dom.js";
import { t } from "../i18n/index.js";

export interface ToastAction {
  label: string;
  run: () => void;
  testId?: string;
}

export interface ToastOptions {
  text: string;
  actions?: ToastAction[];
  /** How long it stays, ms; 0 keeps it until it is closed. */
  ms?: number;
  /** Called once when the toast is gone, however it went (timeout, close, an action). */
  onGone?: () => void;
  testId?: string;
}

export interface ToastHandle {
  close(): void;
}

const DEFAULT_MS = 6500;
let stack: HTMLElement | null = null;

function host(): HTMLElement {
  if (stack?.isConnected) return stack;
  stack = h("div", { class: "toasts", role: "status", "aria-live": "polite", "data-testid": "sb-toasts" });
  document.body.append(stack);
  return stack;
}

export function showToast(options: ToastOptions): ToastHandle {
  let gone = false;
  let timer: number | undefined;
  const el = h("div", { class: "toast", "data-testid": options.testId ?? "sb-toast" });
  const close = (): void => {
    if (gone) return;
    gone = true;
    window.clearTimeout(timer);
    el.remove();
    options.onGone?.();
  };
  el.append(h("span", { class: "toast-text", "data-testid": "sb-toast-text" }, options.text));
  for (const action of options.actions ?? []) {
    el.append(
      h(
        "button",
        {
          type: "button",
          class: "btn btn-small",
          "data-testid": action.testId ?? "sb-toast-action",
          onclick: () => {
            action.run();
            close();
          },
        },
        action.label,
      ),
    );
  }
  el.append(h("button", { type: "button", class: "btn btn-small", "aria-label": t("sb.toast.close"), "data-testid": "sb-toast-close", onclick: close }, "×"));
  host().append(el);
  const ms = options.ms ?? DEFAULT_MS;
  if (ms > 0) timer = window.setTimeout(close, ms);
  return { close };
}

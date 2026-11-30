import { h } from "../lib/dom.js";
import { t, type MessageKey } from "../i18n/index.js";
import { icon } from "./icons.js";

export type PanelId = "people" | "recording" | "setup";

const TITLES: Record<PanelId, MessageKey> = { people: "panel.people", recording: "panel.recording", setup: "panel.setup" };

export interface Drawer {
  el: HTMLElement;
  /** The panel that is open, or null. */
  readonly open: PanelId | null;
  /** The container of one panel: put its content there. */
  body: (id: PanelId) => HTMLElement;
  show: (id: PanelId | null) => void;
  toggle: (id: PanelId) => void;
  /** Called after the open panel changed. */
  onChange: (listener: () => void) => void;
}

/**
 * The side drawer of the stage: one panel at a time (people, recording, setup) beside the conversation instead of cards below it.
 * Opening a panel never rebuilds its content: the panels are containers whose children the room view keeps up to date.
 */
export function drawer(): Drawer {
  let current: PanelId | null = null;
  const listeners: (() => void)[] = [];
  const title = h("h2", { class: "drawer-title", id: "drawer-title" });
  const close = h("button", { type: "button", class: "tb-btn tb-small", "data-testid": "drawer-close", "aria-label": t("panel.close"), title: t("panel.close"), onclick: () => show(null) }, icon("close"));
  const bodies = new Map<PanelId, HTMLElement>();
  for (const id of Object.keys(TITLES) as PanelId[]) {
    bodies.set(id, h("section", { class: "drawer-body", "data-testid": `drawer-${id}`, hidden: true, "aria-labelledby": "drawer-title" }));
  }
  const el = h("aside", { class: "drawer", "data-testid": "drawer", hidden: true, "aria-label": t("panel.group") }, h("header", { class: "drawer-head" }, title, close), ...bodies.values());

  /** What had the focus when a panel opened: it gets it back when the panel closes. */
  let returnFocus: HTMLElement | null = null;

  function show(id: PanelId | null): void {
    if (id === current) return;
    if (id !== null && current === null && document.activeElement instanceof HTMLElement) returnFocus = document.activeElement;
    const hadFocus = el.contains(document.activeElement);
    current = id;
    el.hidden = id === null;
    for (const [panel, body] of bodies) body.hidden = panel !== id;
    if (id !== null) title.textContent = t(TITLES[id]);
    if (id === null && hadFocus) {
      const back = returnFocus;
      returnFocus = null;
      if (back?.isConnected) back.focus();
    }
    for (const listener of listeners) listener();
  }
  el.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && current !== null) {
      event.stopPropagation();
      show(null);
    }
  });

  return {
    el,
    get open() {
      return current;
    },
    body: (id) => bodies.get(id) ?? h("section"),
    show,
    toggle: (id) => show(current === id ? null : id),
    onChange: (listener) => {
      listeners.push(listener);
    },
  };
}

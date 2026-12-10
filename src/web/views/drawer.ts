import { h } from "../lib/dom.js";
import { t, type MessageKey } from "../i18n/index.js";
import { icon } from "./icons.js";

export type PanelId = "people" | "recording";

const TITLES: Record<PanelId, MessageKey> = { people: "panel.people", recording: "panel.recording" };

export interface Drawer {
  el: HTMLElement;
  /** The panel that is open, or null. */
  readonly open: PanelId | null;
  /** The container of one panel: put its content there. */
  body: (id: PanelId) => HTMLElement;
  show: (id: PanelId | null) => void;
  toggle: (id: PanelId) => void;
  /** Whether a panel exists for this person now: its tab shows only then. */
  setAvailable: (id: PanelId, available: boolean) => void;
  /** Called after the open panel changed. */
  onChange: (listener: () => void) => void;
}

/**
 * The panel card of the stage: one panel at a time (people, recording) floating over the right side of the conversation, with a tab
 * per panel in its head. Opening a panel never rebuilds its content: the panels are containers whose children the room view keeps
 * up to date.
 */
export function drawer(): Drawer {
  let current: PanelId | null = null;
  const listeners: (() => void)[] = [];
  const title = h("h2", { class: "drawer-title sr-only", id: "drawer-title" });
  const close = h("button", { type: "button", class: "drawer-close", "data-testid": "drawer-close", "aria-label": t("panel.close"), title: t("panel.close"), onclick: () => show(null) }, icon("close"));
  const bodies = new Map<PanelId, HTMLElement>();
  const tabs = new Map<PanelId, HTMLButtonElement>();
  for (const id of Object.keys(TITLES) as PanelId[]) {
    bodies.set(id, h("section", { class: "drawer-body", "data-testid": `drawer-${id}`, hidden: true, "aria-labelledby": "drawer-title" }));
    tabs.set(id, h("button", { type: "button", class: "drawer-tab", "data-testid": `drawer-tab-${id}`, "aria-pressed": "false", onclick: () => show(id) }, t(TITLES[id])));
  }
  const el = h(
    "aside",
    { class: "drawer glass", "data-testid": "drawer", hidden: true, "aria-label": t("panel.group") },
    h("header", { class: "drawer-head" }, title, h("div", { class: "drawer-tabs", role: "group", "aria-label": t("panel.group") }, ...tabs.values()), close),
    ...bodies.values(),
  );

  /** What had the focus when a panel opened: it gets it back when the panel closes. */
  let returnFocus: HTMLElement | null = null;

  function show(id: PanelId | null): void {
    if (id === current) return;
    if (id !== null && current === null && document.activeElement instanceof HTMLElement) returnFocus = document.activeElement;
    const hadFocus = el.contains(document.activeElement);
    current = id;
    el.hidden = id === null;
    for (const [panel, body] of bodies) body.hidden = panel !== id;
    for (const [panel, tab] of tabs) tab.setAttribute("aria-pressed", String(panel === id));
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
    setAvailable: (id, available) => {
      const tab = tabs.get(id);
      if (tab) tab.hidden = !available;
    },
    onChange: (listener) => {
      listeners.push(listener);
    },
  };
}

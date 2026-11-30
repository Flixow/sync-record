import { h } from "../lib/dom.js";

/** The popover that is open now: opening another closes it, so two never overlap. */
let current: { close: () => void } | null = null;

export interface Popover {
  /** Holds the anchor controls and the panel; put it in the page. */
  el: HTMLElement;
  panel: HTMLElement;
  /** Opens the panel; `trigger` is the control that gets the focus back when it closes. */
  toggle: (trigger: HTMLElement) => void;
  close: () => void;
}

/**
 * A small panel above its anchor (the toolbar of the conversation): closes on Escape, on a press outside it and when another
 * popover opens. `anchors` are the controls that open it; the first one is marked `aria-expanded` while it is open.
 */
export function popover(label: string, panel: HTMLElement, ...anchors: Node[]): Popover {
  panel.classList.add("popover", "glass");
  panel.replaceChildren(h("div", { class: "popover-scroll" }, ...panel.childNodes));
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", label);
  panel.hidden = true;
  const el = h("div", { class: "popover-wrap" }, ...anchors, panel);
  let opener: HTMLElement | null = null;

  const onPress = (event: Event): void => {
    if (event.target instanceof Node && !el.contains(event.target)) close();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    const back = opener;
    close();
    back?.focus();
  };
  const self = { close: () => close() };

  function close(): void {
    if (panel.hidden) return;
    panel.hidden = true;
    opener?.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onPress, true);
    document.removeEventListener("keydown", onKey, true);
    if (current === self) current = null;
  }

  function toggle(trigger: HTMLElement): void {
    if (!panel.hidden) {
      close();
      return;
    }
    current?.close();
    opener = trigger;
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("keydown", onKey, true);
    current = self;
  }

  return { el, panel, toggle, close };
}

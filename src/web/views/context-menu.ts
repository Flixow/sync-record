import { clampToViewport, stepEnabled, submenuPosition, typeAheadIndex } from "../lib/menu-model.js";
import { h } from "../lib/dom.js";

export interface MenuItem {
  label: string;
  /** The key that does the same, shown at the right edge. */
  shortcut?: string;
  disabled?: boolean;
  /** Marks the current choice of a list (a layout, a source). */
  checked?: boolean;
  onSelect?: () => void;
  /** A submenu instead of an action. */
  items?: MenuItem[];
  testId?: string;
}

export type MenuEntry = MenuItem | "separator";

export interface OpenMenu {
  close(): void;
}

export interface MenuOptions {
  /** Viewport position (client coordinates) of the top-left corner. */
  at: { x: number; y: number };
  entries: MenuEntry[];
  /** The accessible name of the menu. */
  label: string;
  /** Gets the focus back when the menu closes without running an action (an action may move the focus itself). */
  returnFocus?: HTMLElement | null;
  onClose?: () => void;
}

interface Row {
  item: MenuItem;
  el: HTMLButtonElement;
}

interface Level {
  el: HTMLElement;
  rows: Row[];
  /** The row of the level below that opened this one. */
  opener: Row | null;
}

const TYPE_AHEAD_MS = 700;
let current: OpenMenu | null = null;

const viewport = (): { width: number; height: number } => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight });

/**
 * A context menu: `role="menu"` with `menuitem` rows, submenus, arrow keys, Home/End, Enter/Space, Esc, type-ahead and focus
 * return. It is kept inside the viewport and closes on an outside press, a scroll, a resize or when the window loses focus.
 * Only one menu is open at a time: opening another closes the first.
 */
export function openMenu(options: MenuOptions): OpenMenu {
  current?.close();
  const levels: Level[] = [];
  let typed = "";
  let typedTimer: number | undefined;
  let closed = false;

  function buildLevel(entries: MenuEntry[], label: string, opener: Row | null): Level {
    const el = h("div", { class: "ctx-menu", role: "menu", "aria-label": label, "data-testid": opener ? "ctx-submenu" : "ctx-menu" });
    const rows: Row[] = [];
    for (const entry of entries) {
      if (entry === "separator") {
        el.append(h("div", { class: "ctx-sep", role: "separator" }));
        continue;
      }
      const disabled = entry.disabled === true || (entry.items !== undefined && entry.items.length === 0);
      const el2 = h(
        "button",
        {
          type: "button",
          class: `ctx-item${entry.checked ? " checked" : ""}`,
          role: entry.checked === undefined ? "menuitem" : "menuitemcheckbox",
          tabindex: -1,
          "aria-disabled": disabled ? "true" : undefined,
          "aria-haspopup": entry.items ? "menu" : undefined,
          "aria-expanded": entry.items ? "false" : undefined,
          "aria-checked": entry.checked === undefined ? undefined : String(entry.checked),
          "data-testid": entry.testId,
        },
        h("span", { class: "ctx-check", "aria-hidden": "true" }, entry.checked ? "✓" : ""),
        h("span", { class: "ctx-label" }, entry.label),
        entry.shortcut ? h("span", { class: "ctx-key" }, entry.shortcut) : entry.items ? h("span", { class: "ctx-key", "aria-hidden": "true" }, "▸") : null,
      );
      const row: Row = { item: entry, el: el2 };
      el2.addEventListener("click", (event) => {
        event.preventDefault();
        activate(row, level);
      });
      el2.addEventListener("pointerenter", () => {
        const at = levels.indexOf(level);
        closeAbove(at);
        if (disabled) return;
        focusRow(level, row);
        if (row.item.items) openSub(row, level, false);
      });
      rows.push(row);
      el.append(el2);
    }
    const level: Level = { el, rows, opener };
    return level;
  }

  const enabledOf = (level: Level): boolean[] => level.rows.map((row) => row.el.getAttribute("aria-disabled") !== "true");

  function focusRow(level: Level, row: Row): void {
    for (const other of level.rows) other.el.tabIndex = other === row ? 0 : -1;
    row.el.focus({ preventScroll: true });
  }

  function place(level: Level, at: { x: number; y: number }, row?: HTMLElement): void {
    document.body.append(level.el);
    const box = level.el.getBoundingClientRect();
    const size = { width: box.width, height: box.height };
    const point = row ? submenuPosition(row.getBoundingClientRect(), size, viewport()) : clampToViewport(at, size, viewport());
    level.el.style.left = `${point.x}px`;
    level.el.style.top = `${point.y}px`;
  }

  function closeAbove(index: number): void {
    while (levels.length > index + 1) {
      const level = levels.pop() as Level;
      level.opener?.el.setAttribute("aria-expanded", "false");
      level.el.remove();
    }
  }

  function openSub(row: Row, parent: Level, focusFirst: boolean): void {
    closeAbove(levels.indexOf(parent));
    if (!row.item.items || row.el.getAttribute("aria-disabled") === "true") return;
    const level = buildLevel(row.item.items, row.item.label, row);
    levels.push(level);
    row.el.setAttribute("aria-expanded", "true");
    place(level, { x: 0, y: 0 }, row.el);
    if (focusFirst) {
      const first = stepEnabled(enabledOf(level), -1, 1);
      if (first >= 0) focusRow(level, level.rows[first] as Row);
    }
  }

  function activate(row: Row, level: Level): void {
    if (row.el.getAttribute("aria-disabled") === "true") return;
    if (row.item.items) {
      openSub(row, level, true);
      return;
    }
    const action = row.item.onSelect;
    close(false);
    action?.();
  }

  function close(restoreFocus = true): void {
    if (closed) return;
    closed = true;
    clearTimeout(typedTimer);
    for (const level of levels) level.el.remove();
    levels.length = 0;
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("contextmenu", onOutsideContext, true);
    window.removeEventListener("resize", onDismiss);
    window.removeEventListener("blur", onDismiss);
    if (current === handle) current = null;
    if (restoreFocus && options.returnFocus?.isConnected) options.returnFocus.focus({ preventScroll: true });
    options.onClose?.();
  }

  const inside = (target: EventTarget | null): boolean => target instanceof Node && levels.some((level) => level.el.contains(target));
  const onPointerDown = (event: PointerEvent): void => {
    if (!inside(event.target)) close(false);
  };
  const onOutsideContext = (event: Event): void => {
    if (inside(event.target)) event.preventDefault();
    else close(false);
  };
  const onScroll = (event: Event): void => {
    if (!inside(event.target)) close(false);
  };
  const onDismiss = (): void => close(false);

  const onKey = (event: KeyboardEvent): void => {
    const level = levels[levels.length - 1] as Level;
    const enabled = enabledOf(level);
    const at = level.rows.findIndex((row) => row.el === document.activeElement);
    const focusAt = (index: number): void => {
      if (index >= 0) focusRow(level, level.rows[index] as Row);
    };
    let handled = true;
    if (event.key === "ArrowDown") focusAt(stepEnabled(enabled, at, 1));
    else if (event.key === "ArrowUp") focusAt(stepEnabled(enabled, at, -1));
    else if (event.key === "Home") focusAt(stepEnabled(enabled, -1, 1));
    else if (event.key === "End") focusAt(stepEnabled(enabled, -1, -1));
    else if (event.key === "ArrowRight") {
      const row = level.rows[at];
      if (row?.item.items) openSub(row, level, true);
    } else if (event.key === "ArrowLeft") {
      if (levels.length > 1) {
        const opener = level.opener;
        closeAbove(levels.length - 2);
        if (opener) focusRow(levels[levels.length - 1] as Level, opener);
      }
    } else if (event.key === "Enter" || event.key === " ") {
      const row = level.rows[at];
      if (row) activate(row, level);
    } else if (event.key === "Escape") {
      if (levels.length > 1) {
        const opener = level.opener;
        closeAbove(levels.length - 2);
        if (opener) focusRow(levels[levels.length - 1] as Level, opener);
      } else close();
    } else if (event.key === "Tab") close();
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      typed += event.key;
      clearTimeout(typedTimer);
      typedTimer = window.setTimeout(() => (typed = ""), TYPE_AHEAD_MS);
      focusAt(typeAheadIndex(level.rows.map((row) => row.item.label), enabled, at, typed));
    } else handled = false;
    // the menu owns the keyboard while it is open: the page's shortcuts must not run behind it
    if (handled || event.key !== "Tab") event.stopPropagation();
    if (handled) event.preventDefault();
  };

  const first = buildLevel(options.entries, options.label, null);
  levels.push(first);
  place(first, options.at);
  const start = stepEnabled(enabledOf(first), -1, 1);
  if (start >= 0) focusRow(first, first.rows[start] as Row);
  else first.el.tabIndex = -1;
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("scroll", onScroll, true);
  document.addEventListener("contextmenu", onOutsideContext, true);
  window.addEventListener("resize", onDismiss);
  window.addEventListener("blur", onDismiss);

  const handle: OpenMenu = { close: () => close() };
  current = handle;
  return handle;
}

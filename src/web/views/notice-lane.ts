import { h } from "../lib/dom.js";
import { t } from "../i18n/index.js";
import { icon, type IconName } from "./icons.js";

/** One notice the lane carries: an element its owner keeps up to date and shows or hides with `hidden`, and how the chip names it. */
export interface LaneNotice {
  el: HTMLElement;
  /** The short title on the chip while this notice is the first one up. */
  title: () => string;
  tone: "info" | "warn";
  icon: IconName;
}

export interface NoticeLane {
  /** The chip and its list, for the status island. Hidden while no notice is up. */
  el: HTMLElement;
  /** The lane's polite live region. The caller puts it where nothing hides it: a live region that has just appeared is not read out. */
  announcer: HTMLElement;
  /** Reads which notices are up; also runs by itself when an owner shows or hides one. */
  update: () => void;
  close: () => void;
  dispose: () => void;
}

/**
 * The notice lane of the status island (S-1127, direction B): the notices that used to stack as cards over the pictures share one
 * chip. The chip names the first notice that is up (`notices` is in priority order) and counts the others; a press opens a list with
 * every notice in full, each with its own buttons. The notice elements stay in the DOM with their test ids; their owners only switch
 * `hidden`, which the lane watches.
 *
 * Screen readers: the notices sit in a closed list, so the lane has one polite live region of its own. It says the title of a notice
 * once, when the notice comes up, and again only when that notice's own title changes ("Za cicho" becomes "Za głośno"); a notice that
 * stays as it is, or the chip naming another notice after the first one went, is not read out again. The region lives outside `el`,
 * which is hidden while no notice is up.
 */
export function noticeLane(notices: readonly LaneNotice[]): NoticeLane {
  const chipIcon = h("span", { class: "lane-icon", "aria-hidden": "true" });
  const chipTitle = h("span", { class: "lane-title" });
  const chipCount = h("span", { class: "lane-count", "data-testid": "notice-count" });
  const list = h("div", { class: "lane-list", id: "notice-list", role: "group", "aria-label": t("lane.group"), "data-testid": "notice-list", hidden: true }, ...notices.map((notice) => notice.el));
  const chip = h(
    "button",
    { type: "button", class: "lane-chip", "aria-expanded": "false", "aria-controls": "notice-list", "data-testid": "notice-lane", onclick: () => setOpen(list.hidden !== false) },
    chipIcon,
    chipTitle,
    chipCount,
    h("span", { class: "lane-caret", "aria-hidden": "true" }, icon("chevronDown")),
  );
  const announcer = h("span", { class: "sr-only", role: "status", "aria-live": "polite", "data-testid": "notice-announcer" });
  const el = h("div", { class: "lane", hidden: true }, chip, list);

  let shownIcon: IconName | null = null;
  /** The notices that are up, with the title each had when the lane last looked. */
  let up = new Map<LaneNotice, string>();

  const onPress = (event: Event): void => {
    if (event.target instanceof Node && !el.contains(event.target)) setOpen(false);
  };
  // Escape closes the list while the focus is in the lane (or nowhere); the focus somewhere else, a panel's own Escape is its own.
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    const focused = document.activeElement;
    const inLane = focused !== null && el.contains(focused);
    if (!inLane && focused !== null && focused !== document.body) return;
    event.stopPropagation();
    setOpen(false);
    if (inLane) chip.focus();
  };

  function setOpen(open: boolean): void {
    if (open === !list.hidden) return;
    list.hidden = !open;
    chip.setAttribute("aria-expanded", String(open));
    el.dataset.open = String(open);
    if (open) {
      document.addEventListener("pointerdown", onPress, true);
      document.addEventListener("keydown", onKey, true);
    } else {
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("keydown", onKey, true);
    }
  }

  function update(): void {
    // A notice dismissed from the open list takes the focused button with it: the focus goes back to the chip, not to the page.
    const focused = document.activeElement;
    const lostFocus = focused instanceof HTMLElement && list.contains(focused) && !focused.checkVisibility();
    const now = notices.filter((notice) => !notice.el.hidden);
    const first = now[0];
    el.hidden = first === undefined;
    if (first === undefined) {
      setOpen(false);
      up = new Map();
      return;
    }
    const titles = new Map(now.map((notice) => [notice, notice.title()]));
    const changed = now.filter((notice) => up.get(notice) !== titles.get(notice));
    const latest = changed[changed.length - 1];
    if (latest) announcer.textContent = titles.get(latest) ?? "";
    up = titles;
    const title = titles.get(first) ?? "";
    if (chipTitle.textContent !== title) chipTitle.textContent = title;
    if (shownIcon !== first.icon) {
      shownIcon = first.icon;
      chipIcon.replaceChildren(icon(first.icon));
    }
    chip.dataset.tone = now.some((notice) => notice.tone === "warn") ? "warn" : "info";
    chipCount.hidden = now.length < 2;
    chipCount.textContent = t("lane.more", { count: now.length - 1 });
    // The name holds what the chip shows (a phone shows the icon and the count only, the name still says the notice).
    const name = now.length < 2 ? t("lane.open", { title }) : `${t("lane.open", { title })} ${chipCount.textContent}`;
    chip.title = name;
    chip.setAttribute("aria-label", name);
    if (lostFocus) chip.focus();
  }

  // An owner that shows or hides its notice outside the room's update (a dismiss button) is seen at once.
  const observer = new MutationObserver(update);
  for (const notice of notices) observer.observe(notice.el, { attributes: true, attributeFilter: ["hidden", "data-state", "data-mode"] });

  return {
    el,
    announcer,
    update,
    close: () => setOpen(false),
    dispose: () => {
      observer.disconnect();
      setOpen(false);
    },
  };
}

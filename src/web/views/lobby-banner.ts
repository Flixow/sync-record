import { waitingPeople, titleWithWaiting, newlyWaiting } from "../lib/lobby-alert.js";
import { h, placeChildren } from "../lib/dom.js";
import { seatInfo } from "../lib/roster-actions.js";
import type { Room } from "../lib/room.js";
import { t } from "../i18n/index.js";

/** Deny cannot be taken back from the host's side and keeps the person out of this browser's room: it asks first. */
export function confirmDeny(room: Room, participantId: string): void {
  const name = room.roster.find((entry) => entry.participantId === participantId)?.name ?? "";
  if (confirm(t("mod.denyConfirm", { name }))) void room.deny(participantId);
}

const CHIME_KEY = "syncrecord.lobbyChime";

function chimeEnabled(): boolean {
  try {
    return localStorage.getItem(CHIME_KEY) === "on";
  } catch {
    return false;
  }
}

/** Two short soft notes; a plain WebAudio tone, no file to load. Failures (a browser that blocks audio before a click) are silent. */
function playChime(): void {
  try {
    const context = new AudioContext();
    const gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, context.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.5);
    gain.connect(context.destination);
    for (const [index, frequency] of [660, 880].entries()) {
      const oscillator = context.createOscillator();
      oscillator.frequency.value = frequency;
      oscillator.connect(gain);
      oscillator.start(context.currentTime + index * 0.18);
      oscillator.stop(context.currentTime + index * 0.18 + 0.3);
    }
    window.setTimeout(() => void context.close(), 1000);
  } catch {
    // no sound: the banner and the title still say it
  }
}

interface WaitingBanner {
  li: HTMLElement;
  text: HTMLElement;
  admit: HTMLButtonElement;
  deny: HTMLButtonElement;
}

/**
 * The host's top-of-page signal that somebody waits in the lobby: "Celina wants to join · Let in · Deny", a count in the page title
 * and an optional chime. It stays until the host acts (the people panel, further down or beside, has the same people and buttons).
 * `title` returns the title the page should carry now.
 */
export function lobbyBanner(room: Room): { el: HTMLElement; update: () => void; title: (base: string) => string } {
  const list = h("ul", { class: "plain-list lobby-alert-list" });
  const chime = h("input", { type: "checkbox", id: "lobby-chime", "data-testid": "lobby-chime" });
  chime.addEventListener("change", () => {
    try {
      localStorage.setItem(CHIME_KEY, chime.checked ? "on" : "off");
    } catch {
      // the choice lasts until the page is closed
    }
    if (chime.checked) playChime();
  });
  const chimeRow = h("label", { class: "check small", for: "lobby-chime" }, chime, h("span", {}, t("lobby.chime")));
  const el = h("section", { class: "banner banner-info lobby-alert", role: "status", "aria-label": t("lobby.alert.group"), "data-testid": "lobby-alert" }, list, chimeRow);

  const rows = new Map<string, WaitingBanner>();
  let seen: ReadonlySet<string> = new Set();
  let count = 0;

  function row(id: string): WaitingBanner {
    const cached = rows.get(id);
    if (cached) return cached;
    const text = h("span", { class: "lobby-alert-text" });
    const admit = h("button", { type: "button", class: "btn btn-small btn-primary", "data-testid": `alert-admit-${id}`, onclick: () => void room.admit(id) }, t("mod.admit"));
    const deny = h("button", { type: "button", class: "btn btn-small btn-ghost", "data-testid": `alert-deny-${id}`, onclick: () => confirmDeny(room, id) }, t("mod.deny"));
    const li = h("li", { class: "lobby-alert-row", "data-testid": `lobby-alert-${id}` }, text, h("span", { class: "row person-actions" }, admit, deny));
    const created = { li, text, admit, deny };
    rows.set(id, created);
    return created;
  }

  function update(): void {
    const waiting = waitingPeople(room.roster, room.isHost && room.isActive && !room.ended);
    count = waiting.length;
    el.hidden = waiting.length === 0;
    const full = seatInfo(room.session.seatsUsed, room.session.maxParticipants, waiting.length).full;
    placeChildren(
      list,
      waiting.map((entry) => {
        const view = row(entry.participantId);
        view.text.textContent = t("lobby.alert.wants", { name: entry.name });
        view.admit.disabled = full;
        view.admit.title = full ? t("mod.admitBlocked") : "";
        view.admit.setAttribute("aria-label", t("mod.admit.label", { name: entry.name }));
        view.deny.setAttribute("aria-label", t("mod.deny.label", { name: entry.name }));
        return view.li;
      }),
    );
    chime.checked = chimeEnabled();
    const next = newlyWaiting(seen, waiting);
    seen = next.ids;
    if (next.fresh && chimeEnabled()) playChime();
  }

  return { el, update, title: (base) => titleWithWaiting(base, count) };
}

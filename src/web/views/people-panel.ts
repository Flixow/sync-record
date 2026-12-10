import { leaveWarningText } from "./end-session.js";
import type { RosterEntry } from "../../shared/protocol.js";
import { h, placeChildren, setChildren } from "../lib/dom.js";
import { meterFraction, needsAttention, type SourceLevel } from "../lib/mic-report.js";
import { readinessDot, readinessOf } from "../lib/take-bar-view-model.js";
import { canMuteAll, rosterActions, seatInfo } from "../lib/roster-actions.js";
import type { Room } from "../lib/room.js";
import { t } from "../i18n/index.js";
import { banner, card } from "./layout.js";
import { confirmDeny } from "./lobby-banner.js";

interface PersonRow {
  li: HTMLElement;
  name: HTMLElement;
  text: HTMLElement;
  dot: HTMLElement;
  tags: HTMLElement;
  level: HTMLElement;
  levelBar: HTMLElement;
  levelFill: HTMLElement;
  levelText: HTMLElement;
  actions: HTMLElement;
  mute: HTMLButtonElement;
  remove: HTMLButtonElement;
  revoke: HTMLButtonElement;
}

interface WaitingRow {
  li: HTMLElement;
  name: HTMLElement;
  admit: HTMLButtonElement;
  deny: HTMLButtonElement;
}

/**
 * Who is in the room and what the host can do about it (ADR 0001, D3, D4, D6): the seat counter, the lobby, lock and auto take switches,
 * the waiting list with Admit and Deny, the people with Mute and Remove, "Mute everyone", and for a guest "Leave the session".
 * Rows are created once per person, so a press or a focus survives every update of the roster.
 */
export function peoplePanel(room: Room): { el: HTMLElement; update: () => void } {
  const seats = h("span", { class: "seats", role: "status", "data-testid": "seats" });
  const head = h("div", { class: "row people-head" }, h("h2", {}, t("roster.title")), seats);

  const lobbyInput = h("input", { type: "checkbox", id: "toggle-lobby", role: "switch", "data-testid": "toggle-lobby" });
  lobbyInput.addEventListener("change", () => void room.setLobby(lobbyInput.checked));
  const lockInput = h("input", { type: "checkbox", id: "toggle-lock", role: "switch", "data-testid": "toggle-lock" });
  lockInput.addEventListener("change", () => void room.setLocked(lockInput.checked));
  const autoTakeInput = h("input", { type: "checkbox", id: "toggle-auto-take", role: "switch", "data-testid": "toggle-auto-take" });
  autoTakeInput.addEventListener("change", () => void room.setAutoTake(autoTakeInput.checked));
  const muteAll = h("button", { type: "button", class: "btn btn-small", "data-testid": "mute-all", onclick: () => void room.muteAll() }, t("mod.muteAll"));
  const muteAllBlock = h("div", { class: "stack" }, muteAll, h("p", { class: "hint" }, t("mod.muteAll.hint")));
  const settings = h(
    "div",
    { class: "stack", role: "group", "aria-label": t("mod.settings") },
    h("label", { class: "check", for: "toggle-lobby" }, lobbyInput, h("span", {}, t("mod.lobby"))),
    h("label", { class: "check", for: "toggle-lock" }, lockInput, h("span", {}, t("mod.lock"))),
    h("label", { class: "check", for: "toggle-auto-take" }, autoTakeInput, h("span", {}, t("mod.autoTake"))),
    muteAllBlock,
  );

  const admitBlocked = banner("warn", t("mod.admitBlocked"), "admit-blocked");
  const waitingTitle = h("h3", {}, t("mod.waiting.title"));
  const waitingEmpty = h("p", { class: "hint", "data-testid": "waiting-empty" }, t("mod.waiting.empty"));
  const waitingList = h("ul", { class: "plain-list", "data-testid": "waiting-list" });
  const waiting = h("section", { class: "stack" }, waitingTitle, waitingEmpty, waitingList, admitBlocked);

  const levelWarnings = h("div", { class: "stack", "data-testid": "level-warnings" });
  const roster = h("ul", { class: "plain-list roster", "data-testid": "roster" });
  const leaveButton = h("button", { type: "button", class: "btn btn-small btn-ghost", "data-testid": "leave-session", onclick: () => void leave() }, t("left.leaveSession"));
  const leaveHint = h("p", { class: "hint" }, t("left.leaveHint"));
  const leaveBlock = h("div", { class: "stack" }, leaveButton, leaveHint);
  // Who is here comes first (S-1127, the approved panel card): the roster, then who waits at the door, then the host's room settings.
  const el = card(null, head, levelWarnings, roster, waiting, settings, leaveBlock);
  el.dataset.testid = "people-panel";

  function leave(): void {
    const warning = leaveWarningText(room.leaveWarning);
    if (confirm((warning ? `${warning}\n\n` : "") + t("left.leaveConfirm"))) void room.leaveSession();
  }

  /** From the viewer's own conversation connection: "in" with a live microphone, "muted", or null (not in the call, or the viewer is not in it to see). */
  function callState(participantId: string): "in" | "muted" | null {
    const call = room.call;
    if (!call?.connected) return null;
    const member = call.members.find((item) => item.identity === participantId);
    return member ? (member.micOn ? "in" : "muted") : null;
  }

  const people = new Map<string, PersonRow>();
  const queue = new Map<string, WaitingRow>();

  function personRow(entry: RosterEntry): PersonRow {
    const cached = people.get(entry.participantId);
    if (cached) return cached;
    const id = entry.participantId;
    const dot = h("span", { class: "dot", "aria-hidden": "true" });
    const name = h("span", { class: "roster-name" });
    const tags = h("span", { class: "tags" });
    const text = h("span", { class: "muted small" });
    const mute = h("button", { type: "button", class: "btn btn-small", "data-testid": `roster-mute-${id}`, onclick: () => void room.muteParticipant(id) });
    const remove = h("button", {
      type: "button",
      class: "btn btn-small btn-ghost",
      "data-testid": `roster-remove-${id}`,
      onclick: () => {
        const current = room.roster.find((item) => item.participantId === id);
        if (confirm(t("mod.removeConfirm", { name: current?.name ?? entry.name }))) void room.removeParticipant(id);
      },
    });
    mute.textContent = t("mod.mute");
    remove.textContent = t("mod.remove");
    // Remove and also end the person's access: every link and token they hold stops working, an unfinished upload included.
    const revoke = h("button", {
      type: "button",
      class: "btn btn-small btn-ghost",
      "data-testid": `roster-revoke-${id}`,
      onclick: () => {
        const current = room.roster.find((item) => item.participantId === id);
        if (confirm(t("mod.revokeConfirm", { name: current?.name ?? entry.name }))) void room.revokeParticipant(id);
      },
    });
    revoke.textContent = t("mod.revoke");
    const actions = h("div", { class: "row person-actions" }, mute, remove, revoke);
    // The level of the guest's microphone at its source, as their own client reports it (AU4): a bar, and the state in words.
    const levelFill = h("span", { class: "level-bar-fill" });
    const levelBar = h("span", { class: "level-bar", role: "img" }, levelFill);
    const levelText = h("span", { class: "small", "data-testid": `roster-level-text-${id}` });
    const level = h("span", { class: "roster-level", hidden: true, "data-testid": `roster-level-${id}` }, levelBar, levelText);
    const li = h("li", { class: "roster-row", "data-testid": `roster-${id}` }, dot, h("span", { class: "roster-who" }, name, tags), text, level, actions);
    const created = { li, name, text, dot, tags, level, levelBar, levelFill, levelText, actions, mute, remove, revoke };
    people.set(id, created);
    return created;
  }

  function waitingRow(entry: RosterEntry): WaitingRow {
    const cached = queue.get(entry.participantId);
    if (cached) return cached;
    const id = entry.participantId;
    const name = h("span", { class: "roster-name" });
    const admit = h("button", { type: "button", class: "btn btn-small btn-primary", "data-testid": `admit-${id}`, onclick: () => void room.admit(id) });
    const deny = h("button", { type: "button", class: "btn btn-small btn-ghost", "data-testid": `deny-${id}`, onclick: () => confirmDeny(room, id) });
    admit.textContent = t("mod.admit");
    deny.textContent = t("mod.deny");
    const li = h("li", { class: "roster-row waiting-row", "data-testid": `waiting-${id}` }, name, h("div", { class: "row person-actions" }, admit, deny));
    const created = { li, name, admit, deny };
    queue.set(id, created);
    return created;
  }

  function update(): void {
    const entries = room.roster;
    const active = entries.filter((entry) => entry.status === "active");
    const waitingEntries = entries.filter((entry) => entry.status === "waiting");
    const host = room.isHost;
    const seatFacts = seatInfo(room.session.seatsUsed, room.session.maxParticipants, waitingEntries.length);
    const callEnabled = room.call !== null;

    seats.textContent = room.session.maxParticipants > 0 ? t("mod.seats", { used: seatFacts.used, max: seatFacts.max }) : "";
    seats.dataset.full = String(seatFacts.full);

    settings.hidden = !host;
    lobbyInput.checked = room.session.settings.lobby;
    lockInput.checked = room.session.settings.locked;
    autoTakeInput.checked = room.session.settings.autoTake;
    muteAllBlock.hidden = !callEnabled; // the hint talks about a conversation: no conversation, no hint
    muteAll.hidden = !canMuteAll(host, callEnabled, entries);

    // The waiting list is the host's: lobby people are invisible to everybody else.
    waiting.hidden = !host || (!room.session.settings.lobby && waitingEntries.length === 0);
    waitingEmpty.hidden = waitingEntries.length > 0;
    admitBlocked.hidden = !(host && seatFacts.admissionBlocked);
    placeChildren(
      waitingList,
      waitingEntries.map((entry) => {
        const row = waitingRow(entry);
        const set = rosterActions({ viewer: { participantId: room.creds.participantId, host }, target: entry, callEnabled, seatsUsed: seatFacts.used, maxSeats: seatFacts.max });
        row.name.textContent = entry.name;
        row.admit.hidden = !set.actions.includes("admit");
        row.deny.hidden = !set.actions.includes("deny");
        row.admit.setAttribute("aria-label", t("mod.admit.label", { name: entry.name }));
        row.deny.setAttribute("aria-label", t("mod.deny.label", { name: entry.name }));
        return row.li;
      }),
    );

    // The microphone of each guest at its source: only the host sees it, and only for people who are in the conversation with their own report.
    const levels = new Map<string, SourceLevel>();
    if (host && room.call?.connected) {
      for (const entry of active) if (entry.participantId !== room.creds.participantId && callState(entry.participantId) !== null) levels.set(entry.participantId, room.call.sourceLevel(entry.participantId));
    }
    const warned = (kind: "quiet" | "silent" | "clipping"): string[] =>
      active.filter((entry) => levels.get(entry.participantId)?.kind === kind).map((entry) => entry.name);
    setChildren(
      levelWarnings,
      ...(["silent", "quiet", "clipping"] as const).map((kind) => {
        const names = warned(kind);
        return names.length > 0 ? banner("warn", t(`level.warn.${kind}`, { names: names.join(", ") }), `level-warning-${kind}`) : null;
      }),
    );

    placeChildren(
      roster,
      active.map((entry) => {
        const row = personRow(entry);
        const mine = entry.participantId === room.creds.participantId;
        const readiness = readinessOf(entry);
        const set = rosterActions({ viewer: { participantId: room.creds.participantId, host }, target: entry, callEnabled, seatsUsed: seatFacts.used, maxSeats: seatFacts.max });
        row.li.dataset.state = entry.state;
        row.li.dataset.readiness = readiness;
        // The same dot and the same words as the readiness list of the take bar.
        row.dot.className = `dot ${readinessDot(readiness)}`;
        row.name.textContent = entry.name;
        const inCall = callState(entry.participantId);
        row.tags.replaceChildren(
          ...[mine ? t("roster.you") : null, entry.host ? t("roster.host") : null, inCall === "muted" ? t("roster.muted") : inCall === "in" ? t("roster.inCall") : null].flatMap((label) => (label ? [h("span", { class: "tag" }, label)] : [])),
        );
        const alert = room.micAlerts.find((item) => item.participantId === entry.participantId);
        row.li.dataset.mic = alert?.reason ?? "ok";
        if (alert) row.tags.append(h("span", { class: "tag tag-warn", "data-testid": `roster-mic-${entry.participantId}` }, t("mic.alert.tag")));
        row.text.textContent = t(`take.ready.${readiness}`);
        row.text.textContent += entry.kinds.length > 0 ? ` · ${entry.kinds.map((kind) => t(`rec.track.${kind}`)).join(", ")}` : "";
        const level = levels.get(entry.participantId);
        row.level.hidden = level === undefined;
        if (level) {
          const kind = level.kind;
          row.level.dataset.state = kind;
          row.level.dataset.attention = String(needsAttention(level) || kind === "clipping");
          const db = "peakDb" in level ? String(Math.round(level.peakDb)) : "";
          row.levelText.textContent = t(`level.row.${kind}`, { db });
          const label = t("level.row.bar", { name: entry.name });
          row.levelBar.setAttribute("aria-label", `${label}: ${row.levelText.textContent}`);
          row.levelFill.style.transform = `scaleX(${("peakDb" in level ? meterFraction(level.peakDb) : 0).toFixed(2)})`;
        }
        row.actions.hidden = set.actions.length === 0;
        row.mute.hidden = !set.actions.includes("mute");
        row.remove.hidden = !set.actions.includes("remove");
        row.revoke.hidden = row.remove.hidden;
        row.mute.setAttribute("aria-label", t("mod.mute.label", { name: entry.name }));
        row.remove.setAttribute("aria-label", t("mod.remove.label", { name: entry.name }));
        return row.li;
      }),
    );

    // A guest can free their seat when nothing of theirs is recording or uploading.
    leaveBlock.hidden = host || !room.isActive;
    leaveButton.disabled = !room.canLeave;
  }

  return { el, update };
}

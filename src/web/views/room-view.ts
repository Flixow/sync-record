import { MAX_PARTICIPANTS } from "../../shared/protocol.js";
import { MAX_ATTEMPTS } from "../lib/mic-recovery.js";
import type { TrackKind } from "../../shared/protocol.js";
import { clientNowMs } from "../lib/clock.js";
import { CallPrefs } from "../lib/call-prefs.js";
import { h, placeChildren, setChildren } from "../lib/dom.js";
import type { LocalRecording } from "../lib/opfs.js";
import type { Room } from "../lib/room.js";
import type { RecorderLike } from "../lib/room-env.js";
import { roomScreen } from "../lib/room-screen.js";
import { segmentNumber } from "../lib/screen-share.js";
import { formatBytes, formatDuration, minutesLeft, plannedBytes, PLANNED_HOURS, storageLevel } from "../lib/storage-math.js";
import { uploadModeLine } from "../lib/upload-view-model.js";
import { getLang, t } from "../i18n/index.js";
import { inviteExpiresAtMs, formatInviteExpiry } from "../lib/invite-expiry.js";
import { callControls, dockButton, face } from "./call-toolbar.js";
import { callStage } from "./call-stage.js";
import { drawer, type PanelId } from "./drawer.js";
import { devicePanel } from "./device-panel.js";
import { icon, type IconName } from "./icons.js";
import { banner, card, header } from "./layout.js";
import { lobbyBanner } from "./lobby-banner.js";
import { callOnlyNotice, membershipCard } from "./membership-view.js";
import { noticeLane } from "./notice-lane.js";
import { peoplePanel } from "./people-panel.js";
import { placeDeviceOptions } from "./select-options.js";
import { takeBar } from "./take-bar.js";

/** "Screen", and "Screen #2" for the second share of this take. */
function trackName(recording: LocalRecording, recorders: readonly RecorderLike[]): string {
  const name = t(`rec.track.${recording.meta.kind}`);
  const recorder = recorders.find((item) => item.recording === recording);
  const number = recorder ? segmentNumber(recorders, recorder) : 1;
  return number > 1 ? `${name} #${number}` : name;
}

const KIND_ORDER: TrackKind[] = ["audio", "camera", "screen"];

/**
 * Builds the room page and returns it with an `update` that mirrors `room`
 * state into the DOM. Somebody who is in the room sees the stage: the conversation fills the window and every control floats over it
 * as a glass island (S-1127, direction B: the brand and the session, the status island, the dock, the panel card); everything else
 * (the lobby, a removed or ended participant, the results) is a page of cards. Controls (inputs, selects, buttons) are created once and
 * re-attached on every update, so focus, open dropdowns and clicks survive the frequent progress updates.
 */
export function roomView(room: Room): { el: HTMLElement; update: () => void } {
  // ---- persistent controls --------------------------------------------------
  const button = (testId: string, classes: string, onclick: () => void): HTMLButtonElement =>
    h("button", { type: "button", class: classes, "data-testid": testId, onclick });
  const hpTestButton = button("hp-test", "btn btn-small", () => void room.runBleedTest());
  const devices = devicePanel(room);
  // The take's Stop is the host's "Stop take"; this one ends only this person's own recording and the take goes on, so it is quiet.
  const stopButton = button("stop-recording", "btn btn-ghost", () => {
    if (confirm(t("rec.stopConfirm"))) void room.stopMine("stopped");
  });
  const beepButton = button("host-beep", "btn", () => void room.hostBeep());
  const highlightButton = button("mark-highlight", "btn", () => void room.markHighlight());
  const highlightNote = h("p", { class: "hint", role: "status", "data-testid": "highlight-note" });
  const forceButton = button("force-end", "btn btn-small btn-ghost", () => {
    const waiting = (room.results?.participants ?? []).filter((p) => p.tracks.some((track) => track.status === "receiving")).map((p) => p.displayName);
    if (confirm(t("res.forceConfirm", { names: waiting.length > 0 ? waiting.join(", ") : "-" }))) void room.endSession(true);
  });
  const refreshButton = button("refresh-results", "btn btn-small", () => void room.pollResults());
  const copyButton = button("copy-invite", "btn btn-small", () => undefined);
  const retryLockButton = button("retry-lock", "btn btn-small", () => void room.retryLock());
  const inviteInput = h("input", { type: "text", readonly: true, "aria-label": t("room.invite.label"), "data-testid": "invite-link" });
  inviteInput.addEventListener("focus", () => inviteInput.select());
  const replaceButton = button("replace-invite", "btn btn-small btn-ghost", () => {
    if (confirm(t("room.invite.replaceConfirm"))) void room.replaceInvite().then((ok) => (copiedNote.textContent = ok ? t("room.invite.replaced") : ""));
  });
  const copiedNote = h("span", { class: "hint", role: "status" });
  const inviteUntil = h("p", { class: "hint", "data-testid": "invite-until" });

  // ---- containers -----------------------------------------------------------
  const banners = h("div", { class: "banners" });
  const devicesBody = h("div", { class: "stack" });
  const hpTestBody = h("div", { class: "stack" });
  const storageBody = h("div", { class: "stack" });
  const recordingBody = h("div", { class: "stack" });
  const trackList = h("ul", { class: "plain-list" });
  const clapSlot = h("div");
  // The browser storage while recording: running low is a notice of the lane; the critical level and a refused write (keep this tab
  // open) ask for attention now and float above the dock.
  const liveStorageSlot = h("div");
  const urgentStorageSlot = h("div");
  const finishedBody = h("div", { class: "stack" });
  const resultsList = h("div");
  const localBody = h("ul", { class: "plain-list local-list", "data-testid": "local-recordings" });
  const inviteBody = h("div", { class: "stack" });

  const prepareStatus = h("p", { class: "prepare-status", role: "status", "data-testid": "prepare-status" });
  // The device setup is a popover of the toolbar: what is still missing, the devices, the headphones and the disk.
  const setupBody = h(
    "div",
    { class: "stack", "data-testid": "device-setup" },
    h("p", { class: "hint" }, t("setup.lead")),
    prepareStatus,
    h("section", { class: "step" }, h("h3", {}, t("setup.devices.title")), devicesBody),
    h("section", { class: "step" }, h("h3", {}, t("hp.title")), hpTestBody),
    h("section", { class: "step" }, h("h3", {}, t("st.title")), storageBody),
  );
  const recordingCard = card(t("rec.title"), recordingBody);
  const finishedCard = card(t("fin.title"), finishedBody);
  const resultsCard = card(t("res.title"), h("p", { class: "hint" }, t("res.body")), resultsList);
  const localCard = card(t("local.title"), localBody, h("p", { class: "hint" }, t("local.note")));
  const inviteCard = card(t("room.invite.title"), inviteBody);
  const people = peoplePanel(room);
  const lobbyAlert = lobbyBanner(room);
  const prefs = new CallPrefs(room.sid);
  const panel = drawer();
  const take = takeBar(room, () => controls.openSetup());
  const membership = membershipCard(room);
  const callOnlyBanner = callOnlyNotice();
  const callOffBanner = h("div", { class: "banner banner-warn", role: "status", "data-testid": "call-off-notice" });
  const callOffTitle = h("strong", {});
  const callOffBody = h("p", {});
  callOffBanner.append(callOffTitle, callOffBody);
  /** The host's invite link, or null for somebody who has none to give. */
  const inviteLink = (): string | null => (room.isHost && room.creds.inviteToken ? `${location.origin}/join/${room.sid}#${room.creds.inviteToken}` : null);
  const stage = callStage(room, prefs, inviteLink);
  // Without room in the dock for the recording panel (a phone, a mid-size window), the "more" menu opens it (CSS `menu-narrow`, `menu-mid`).
  const narrowRecording = h("button", { type: "button", class: "menu-item menu-narrow menu-mid", "data-testid": "more-recording", onclick: () => panel.show("recording") }, icon("record"), h("span", {}, t("tb.label.recording")));
  const controls = callControls(room, prefs, setupBody, [narrowRecording, take.endButton]);
  // A choice of layout or a pin shows at once, without waiting for the next change of the room.
  const unsubscribePrefs = prefs.subscribe(() => {
    stage.update();
    controls.update();
  });
  // On a narrow screen the page of cards becomes one list; each part names its place in it (see `.room-grid` in styles.css).
  const slots: [HTMLElement, string][] = [
    [membership.el, "membership"],
    [finishedCard, "after"],
    [resultsCard, "after"],
    [localCard, "local"],
    [inviteCard, "invite"],
    [people.el, "people"],
  ];
  for (const [element, slot] of slots) element.dataset.slot = slot;

  // static texts of persistent buttons
  stopButton.textContent = t("rec.stop");
  beepButton.textContent = t("rec.beep");
  highlightButton.textContent = t("rec.highlight");
  highlightButton.title = t("rec.highlightHint");
  beepButton.title = t("rec.beepHint");
  forceButton.textContent = t("res.force");
  refreshButton.textContent = t("res.refresh");
  copyButton.textContent = t("room.invite.copy");
  retryLockButton.textContent = t("room.lock.retry");

  // ---- static layout --------------------------------------------------------
  const micText = h("strong");
  const micAction = h("span");
  const micDismiss = h("button", { type: "button", class: "banner-close", "aria-label": t("common.dismiss"), "data-testid": "mic-warning-dismiss", onclick: () => room.dismissMicWarning() }, "×");
  const micWarningEl = h("div", { class: "banner banner-warn", role: "status", "aria-label": t("mic.warn.group"), "data-testid": "mic-warning" }, micText, " ", micAction, micDismiss);
  // The recorded microphone was lost during a take: what happened, and the one action that brings it back (pick a microphone).
  const lostText = h("strong");
  const lostPick = h("select", { "data-testid": "mic-lost-pick", "aria-label": t("mic.lost.pick") });
  lostPick.addEventListener("change", () => {
    if (lostPick.value) void room.chooseMic(lostPick.value);
  });
  const lostPickLabel = h("label", { class: "mic-lost-pick" }, h("span", {}, t("mic.lost.pick")), " ", lostPick);
  const micLostEl = h("div", { class: "banner banner-error", role: "alert", "aria-label": t("mic.lost.group"), "data-testid": "mic-lost" }, lostText, " ", lostPickLabel);
  let lostOptions = "";
  // The host is told, by name, which microphones are not being recorded while a take runs (the people drawer and the tiles say it too).
  const alertList = h("ul", { class: "plain-list" });
  let alertSignature = "";
  const micAlertEl = h("div", { class: "banner banner-error", role: "alert", "aria-label": t("mic.alert.group"), "data-testid": "mic-alerts-banner" }, alertList);
  let echoDismissed = false;
  const echoDismiss = h("button", {
    type: "button",
    class: "banner-close",
    "aria-label": t("common.dismiss"),
    "data-testid": "echo-note-dismiss",
    onclick: () => {
      echoDismissed = true;
      echoNote.hidden = true;
    },
  }, "×");
  const echoNote = h("div", { class: "banner banner-info", role: "status", "data-testid": "echo-note" }, h("strong", {}, t("echo.note.title")), h("p", {}, t("echo.note.body")), echoDismiss);
  const uploadLine = h("p", { class: "lane-note", role: "status", "data-testid": "upload-mode" });
  liveStorageSlot.hidden = true;
  urgentStorageSlot.hidden = true;

  setChildren(
    recordingBody,
    trackList,
    h("p", { class: "hint" }, t("rec.keepOpen")),
    h("div", { class: "row" }, highlightButton, beepButton, stopButton),
    highlightNote,
  );
  const inviteHint = h("p", { class: "hint" });
  setChildren(
    inviteBody,
    inviteHint,
    inviteInput,
    inviteUntil,
    copyButton,
    replaceButton,
    copiedNote,
  );

  // ---- the stage -------------------------------------------------------------
  // Floating glass (S-1127, direction B): the conversation fills the window and every control is an island over it. Top left the
  // brand with the language and the session; top centre one status island, the take state and the notice lane in one; bottom
  // centre the dock; the panels are a card on the right. Only what asks for a press now (an error, somebody at the door, the clap,
  // a take this person is not in) floats above the dock as a card. Nothing over a picture is blurred (docs/liquid-glass.md).
  const recBadge = h("span", { class: "rec-badge", "data-testid": "rec-badge" }, h("span", { class: "dot-live" }), t("rec.live"));
  recBadge.hidden = true;
  // The lane in priority order: the first notice that is up names the chip.
  const lane = noticeLane([
    { el: micWarningEl, title: () => t(`lane.mic.${room.micWarning ?? "quiet"}`), tone: "warn", icon: "mic" },
    stage.notices.mutedByHost,
    stage.notices.joinedMuted,
    { el: liveStorageSlot, title: () => t("lane.storage"), tone: "warn", icon: "warn" },
    { el: take.hints.long, title: () => t("lane.take.long"), tone: "warn", icon: "warn" },
    { el: take.hints.callOnly, title: () => t("lane.take.callOnly"), tone: "warn", icon: "warn" },
    { el: take.hints.host, title: () => t("lane.take.hint"), tone: "info", icon: "people" },
    { el: callOnlyBanner, title: () => t("callOnly.title"), tone: "info", icon: "info" },
    { el: uploadLine, title: () => t(uploadLine.dataset.mode === "paused" ? "lane.upload.paused" : "lane.upload.trickle"), tone: "info", icon: "upload" },
    { el: echoNote, title: () => t("echo.note.title"), tone: "info", icon: "headphones" },
    stage.notices.micRecorded,
    stage.notices.cameraRecorded,
    stage.notices.noCamera,
  ]);
  const islandTake = h("div", { class: "island-take" }, recBadge, take.status, take.notRecording, take.speech);
  const island = h("div", { class: "status-island glass", "data-testid": "status-island" }, islandTake, h("span", { class: "island-sep", "aria-hidden": "true" }), lane.el);
  // Top left: the brand with the language (the page header, moved here while the stage shows) and the session with the invite link.
  let copiedTimer: number | null = null;
  const copyName = (copied: boolean): void => {
    const name = copied ? t("room.invite.copied") : t("session.copyInvite", { id: room.sid.slice(0, 8) });
    sessionCopy.dataset.copied = String(copied);
    sessionCopy.title = name;
    sessionCopy.setAttribute("aria-label", name);
  };
  const sessionCopy = h("button", {
    type: "button",
    class: "session-copy",
    "data-testid": "session-copy",
    onclick: () => {
      const link = inviteLink();
      if (link === null) return;
      void navigator.clipboard.writeText(link).then(() => {
        copyName(true);
        if (copiedTimer !== null) window.clearTimeout(copiedTimer);
        copiedTimer = window.setTimeout(() => copyName(false), 2000);
      });
    },
  }, icon("link"), icon("check"));
  copyName(false);
  const sessionChip = h("div", { class: "session-chip glass" });
  const topLeft = h("div", { class: "stage-topleft" });
  const stageView = h("div", { class: "stage-view" }, callOffBanner, stage.el);
  // What asks for a press now floats above the dock: the host's lobby alert, a take this person is not in, errors of the conversation,
  // the clap prompt, a lost microphone.
  const toasts = h("div", { class: "stage-toasts" }, lobbyAlert.el, take.banner, stage.alerts, clapSlot, urgentStorageSlot, micLostEl, micAlertEl);
  const stageMain = h("div", { class: "stage-main" }, stageView, stage.invite, topLeft, island, toasts, lane.announcer);

  const PANELS: [PanelId, IconName, "panel.people" | "panel.recording", "tb.label.people" | "tb.label.recording"][] = [
    ["people", "people", "panel.people", "tb.label.people"],
    ["recording", "record", "panel.recording", "tb.label.recording"],
  ];
  const panelButtons = new Map<PanelId, { button: HTMLButtonElement; badge: HTMLElement }>();
  for (const [id, iconName, label, short] of PANELS) {
    const badge = h("span", { class: "tb-badge" });
    badge.hidden = true;
    const button = dockButton(`panel-${id}`, id === "recording" ? "dock-panel dock-wide" : "dock-panel", short, () => panel.toggle(id));
    face(button, iconName, t(label));
    button.setAttribute("aria-expanded", "false");
    button.querySelector(".dock-icon")?.after(badge);
    panelButtons.set(id, { button, badge });
  }
  const toolbar = h(
    "div",
    { class: "toolbar dock glass", role: "toolbar", "aria-label": t("call.toolbar"), "data-testid": "toolbar" },
    h("div", { class: "dock-take-slot" }, take.startButton, take.stopButton),
    controls.el,
    h("div", { class: "dock-group dock-panels", role: "group", "aria-label": t("panel.group") }, ...[...panelButtons.values()].map((item) => item.button), controls.leave),
  );
  const stageEl = h("section", { class: "stage", "data-testid": "stage", "aria-label": t("call.title") }, stageMain, panel.el, toolbar);
  stageEl.hidden = true;
  const available: Record<PanelId, boolean> = { people: false, recording: false };
  function syncPanelButtons(): void {
    for (const [id, item] of panelButtons) {
      item.button.hidden = !available[id];
      item.button.setAttribute("aria-pressed", String(panel.open === id));
      item.button.setAttribute("aria-expanded", String(panel.open === id));
      panel.setAvailable(id, available[id]);
    }
    narrowRecording.hidden = !available.recording;
    stageEl.dataset.panel = String(panel.open !== null);
  }
  panel.onChange(syncPanelButtons);
  const sideCol = h("div", { class: "side-col" });
  /** Puts `children` into `parent` in order; one that is there already is not touched, so focus and scroll survive updates. */
  function place(parent: HTMLElement, children: readonly HTMLElement[]): void {
    for (const child of children) if (child.parentElement !== parent) parent.append(child);
  }
  let setupOffered = false;

  // ---- update helpers -------------------------------------------------------
  /** The one device panel sits in the lobby card while the person waits, and in the devices popover of the toolbar once they have a seat. */
  function updateDevices(): void {
    const slot = room.session.status === "waiting" ? membership.deviceSlot : devicesBody;
    if (devices.el.parentElement !== slot) slot.append(devices.el);
    devices.update();
  }

  // The headphone test sits in the devices popover under the device panel: its button stays in place on updates so it keeps focus.
  const hpTestHint = h("p", { class: "hint" }, t("hp.body"));
  const hpTestNeedsMic = h("p", { class: "hint" }, t("hp.testNeedsMic"));
  let hpBleedResult: HTMLElement | null = null;
  function updateHeadphoneTest(): void {
    hpTestButton.textContent = room.bleedBusy ? t("hp.testing") : t("hp.test");
    hpTestButton.disabled = room.bleedBusy || room.permission !== "granted";
    const bleedKind = room.bleed?.verdict === "bleed" ? "warn" : "info";
    const bleedText = room.bleed ? (room.bleed.verdict === "bleed" ? t("hp.bleed", { db: Math.round(room.bleed.riseDb) }) : t("hp.quiet")) : null;
    if (bleedText === null) hpBleedResult = null;
    else if (hpBleedResult?.textContent !== bleedText) hpBleedResult = banner(bleedKind, bleedText, "hp-bleed-result");
    placeChildren(hpTestBody, [hpTestHint, hpTestButton, room.permission !== "granted" ? hpTestNeedsMic : null, hpBleedResult].filter((element) => element !== null));
  }

  function updateStorage(): void {
    const storage = room.storage;
    if (!storage || storage.quota === 0) {
      setChildren(storageBody, h("p", { class: "hint" }, t("st.unknown")));
      return;
    }
    const kinds = room.kinds;
    const level = storageLevel(storage.free, kinds);
    const text = level === "ok" ? t("st.ok") : level === "low" ? t("st.low") : t("st.critical", { minutes: minutesLeft(storage.free, kinds) });
    setChildren(
      storageBody,
      h("p", { "data-testid": "storage-line" }, t("st.line", { free: formatBytes(storage.free), usage: formatBytes(storage.usage), hours: PLANNED_HOURS, need: formatBytes(plannedBytes(kinds)) })),
      banner(level === "ok" ? "ok" : level === "low" ? "warn" : "error", text, `storage-${level}`),
      room.persisted === null ? null : h("p", { class: "hint" }, room.persisted ? t("st.persisted") : t("st.notPersisted")),
    );
  }

  function trackRow(recording: LocalRecording, live: boolean): HTMLElement {
    const status = room.uploader.statusOf(recording);
    const uploaded = recording.meta.complete ? recording.totalBytes : status.uploaded;
    const bar = h("div", { class: "bar-fill" });
    bar.style.width = `${Math.min(100, Math.round((uploaded / Math.max(1, recording.totalBytes)) * 100))}%`;
    return h(
      "li",
      { class: "track-row", "data-testid": `track-${recording.meta.kind}`, "data-upload": status.phase },
      h("div", { class: "track-head" }, h("strong", {}, trackName(recording, room.recorders)), live ? h("span", { class: "dot-live" }) : null, h("span", { class: `pill pill-${status.phase}` }, t(`rec.upload.${status.phase}`))),
      h("div", { class: "bar" }, bar),
      h("div", { class: "muted small" }, `${t("rec.saved", { size: formatBytes(recording.localBytes) })} · ${t("rec.uploaded", { size: formatBytes(uploaded) })}`),
    );
  }

  const currentRecordings = (): LocalRecording[] =>
    room.recordings
      .filter((rec) => room.recorders.some((r) => r.recording === rec))
      .sort((a, b) => KIND_ORDER.indexOf(a.meta.kind) - KIND_ORDER.indexOf(b.meta.kind));

  function updateRecording(): void {
    const live = new Set(room.recorders.filter((r) => r.active).map((r) => r.recording));
    beepButton.hidden = !room.isHost;
    const lastHighlight = room.highlights[room.highlights.length - 1];
    highlightNote.textContent = lastHighlight === undefined ? t("rec.highlightHint") : t("rec.highlightLast", { time: formatDuration(lastHighlight), count: room.highlights.length });
    setChildren(
      clapSlot,
      clientNowMs() < room.clapUntilMs ? h("div", { class: "clap", role: "status", "data-testid": "clap-prompt" }, h("strong", {}, t("rec.clap.title")), h("p", {}, t("rec.clap.body"))) : null,
    );
    const liveStorage = room.liveStorage;
    const hold = room.storageHold;
    const urgent = hold !== null || liveStorage?.level === "critical";
    const low = !urgent && liveStorage?.level === "low";
    liveStorageSlot.hidden = !low;
    urgentStorageSlot.hidden = !urgent;
    setChildren(
      liveStorageSlot,
      low && liveStorage ? banner("warn", t("st.liveLow", { free: formatBytes(liveStorage.free), minutes: liveStorage.minutes }), "storage-live") : null,
    );
    setChildren(
      urgentStorageSlot,
      hold
        ? banner(
            "error",
            `${hold.full ? t("st.held") : t("st.heldError", { message: hold.message })}${hold.bytes > 0 ? ` ${t("st.heldNow", { held: formatBytes(hold.bytes) })}` : ""}`,
            "storage-held",
          )
        : urgent && liveStorage
          ? banner("error", t("st.liveCritical", { free: formatBytes(liveStorage.free), minutes: liveStorage.minutes }), "storage-live")
          : null,
    );
    setChildren(trackList, ...currentRecordings().map((rec) => trackRow(rec, live.has(rec))));
  }

  function updateFinished(): void {
    const mine = [...room.recordings].sort((a, b) => a.meta.startClientMs - b.meta.startClientMs || KIND_ORDER.indexOf(a.meta.kind) - KIND_ORDER.indexOf(b.meta.kind));
    const allDone = mine.every((rec) => rec.meta.complete);
    setChildren(
      finishedBody,
      mine.length === 0
        ? banner("info", t("fin.nothing"), "finished-nothing")
        : banner(allDone ? "ok" : "info", allDone ? t("fin.done") : t("fin.uploading"), allDone ? "finished-done" : "finished-uploading"),
      mine.length > 0 ? h("ul", { class: "plain-list" }, ...mine.map((rec) => trackRow(rec, false))) : null,
    );
  }

  function updateResults(): void {
    const manifest = room.results;
    setChildren(
      resultsList,
      manifest
        ? h(
            "ul",
            { class: "plain-list", "data-testid": "results" },
            ...manifest.participants.flatMap((participant) =>
              participant.tracks.map((track) =>
                h(
                  "li",
                  { class: "result-row", "data-status": track.status },
                  h("span", {}, `${participant.displayName} · ${t(`rec.track.${track.kind}`)}${track.segment > 1 ? ` #${track.segment}` : ""}`),
                  h("span", { class: `pill pill-${track.status}` }, t(`res.status.${track.status}`)),
                  track.file ? h("code", {}, `${participant.participantId}/${track.file}`) : null,
                ),
              ),
            ),
          )
        : null,
      h("div", { class: "row" }, refreshButton, forceButton),
      h("p", { class: "hint" }, t("res.forceHint")),
      manifest && manifest.participants.every((p) => p.tracks.every((track) => track.status === "ok" || track.status === "failed"))
        ? h("a", { class: "btn btn-primary", href: `/project/${room.sid}`, "data-testid": "open-project" }, t("pj.open"))
        : null,
    );
  }

  // One row per local recording; the row and its buttons live as long as the recording does.
  type LocalRow = { li: HTMLElement; info: HTMLElement; pill: HTMLElement; download: HTMLElement };
  const localRows = new Map<string, LocalRow>();
  const empty = h("li", { class: "muted" }, t("local.empty"));

  function localRow(rec: LocalRecording): LocalRow {
    const cached = localRows.get(rec.meta.recordingId);
    if (cached) return cached;
    const download = button(`download-${rec.meta.kind}`, "btn btn-small", () => void room.download(rec));
    download.textContent = t("local.download");
    const remove = button(`delete-${rec.meta.kind}`, "btn btn-small btn-ghost", () => {
      if (confirm(rec.meta.complete ? t("local.deleteComplete") : t("local.deleteIncomplete"))) {
        void room.deleteLocal(rec).then(() => {
          localRows.delete(rec.meta.recordingId);
          room.notify();
        });
      }
    });
    remove.textContent = t("local.delete");
    const info = h("span", { class: "muted small" });
    const pill = h("span", { class: "pill" });
    const li = h(
      "li",
      { class: "local-row", "data-testid": `local-${rec.meta.kind}` },
      h("div", {}, h("strong", {}, t(`rec.track.${rec.meta.kind}`)), info),
      pill,
      h("div", { class: "row" }, download, remove),
    );
    const created = { li, info, pill, download };
    localRows.set(rec.meta.recordingId, created);
    return created;
  }

  function updateLocal(): void {
    if (room.recordings.length === 0) {
      setChildren(localBody, empty);
      return;
    }
    setChildren(
      localBody,
      ...room.recordings.map((rec) => {
        const row = localRow(rec);
        row.li.dataset.complete = String(rec.meta.complete);
        row.li.dataset.localBytes = String(rec.localBytes);
        // Once uploaded parts left the device, a download would miss them: the server has the track.
        row.download.hidden = rec.releasedBytes > 0;
        const size = formatBytes(rec.totalBytes);
        // A recording that left the device in part says how much of it is still here.
        row.info.textContent = ` ${new Date(rec.meta.startClientMs || Date.now()).toLocaleTimeString(getLang())} · ${rec.releasedBytes > 0 ? `${size} · ${t("rec.saved", { size: formatBytes(rec.localBytes) })}` : size}`;
        const phase = room.uploader.statusOf(rec).phase;
        row.pill.className = `pill pill-${rec.meta.complete ? "done" : phase}`;
        row.pill.textContent = rec.meta.complete ? t("local.complete") : t(`rec.upload.${phase}`);
        return row.li;
      }),
    );
  }

  function updateInvite(): void {
    const token = room.creds.inviteToken;
    inviteCard.hidden = !room.isHost || !token;
    if (inviteCard.hidden) return;
    inviteHint.textContent = t(room.callAvailable ? "room.invite.hint" : "room.invite.hint.noCall", { max: MAX_PARTICIPANTS });
    inviteInput.value = inviteLink() ?? "";
    const until = inviteExpiresAtMs(token);
    inviteUntil.hidden = until === null;
    if (until !== null) inviteUntil.textContent = t("room.invite.until", { when: formatInviteExpiry(until, getLang()) });
    replaceButton.textContent = t("room.invite.replace");
    copyButton.onclick = () => void navigator.clipboard.writeText(inviteInput.value).then(() => (copiedNote.textContent = t("room.invite.copied")));
  }

  const lostPlaceholder = h("option", { value: "" }, t("mic.lost.pick.placeholder"));
  function updateMicLost(): void {
    const loss = room.micLoss;
    micLostEl.hidden = loss === null;
    if (loss === null) return;
    micLostEl.dataset.state = loss.state;
    lostText.textContent = t(`mic.lost.${loss.state}`, { attempt: loss.attempt, max: MAX_ATTEMPTS });
    // the picker offers the microphones that are plugged in now; only a device that comes or goes changes its options, so an open list
    // is not closed under the pointer (a Bluetooth headset that reconnects fires device changes again and again)
    const mics = room.devices.mics;
    const signature = `${room.micId}|${mics.map((mic) => `${mic.deviceId}:${mic.label}`).join(",")}`;
    if (signature !== lostOptions) {
      lostOptions = signature;
      placeDeviceOptions(lostPick, mics, (mic, index) => mic.label || t("mic.lost.pick.device", { n: index + 1 }), [lostPlaceholder]);
      if (document.activeElement !== lostPick) lostPick.value = "";
    }
    lostPickLabel.hidden = loss.state !== "failed";
  }

  function updateMicAlerts(): void {
    const alerts = room.isHost ? room.micAlerts : [];
    micAlertEl.hidden = alerts.length === 0;
    // Rebuilt only when what it says changes: a live region that is replaced on every update is read out again each time.
    const signature = alerts.map((alert) => `${alert.participantId}:${alert.reason}:${alert.sinceMs}`).join("|");
    if (signature === alertSignature) return;
    alertSignature = signature;
    setChildren(
      alertList,
      ...alerts.map((alert) =>
        h(
          "li",
          { "data-testid": `mic-alert-${alert.participantId}`, "data-reason": alert.reason },
          t(`mic.alert.${alert.reason}`, { name: alert.name, since: new Date(alert.sinceMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) }),
        ),
      ),
    );
  }

  function updateNotes(): void {
    updateMicLost();
    updateMicAlerts();
    const warning = room.micWarning;
    micWarningEl.hidden = warning === null;
    if (warning !== null) {
      micWarningEl.dataset.state = warning;
      micText.textContent = t(`mic.warn.${warning}`);
      micAction.textContent = t(`mic.warn.${warning}.action`);
    }
    const line = uploadModeLine(room.uploadMode, room.unfinishedRecordings.length > 0);
    uploadLine.hidden = line === null;
    uploadLine.dataset.mode = line ?? "full";
    if (line) uploadLine.textContent = t(line === "trickle" ? "upload.trickle" : "upload.paused");
    echoNote.hidden = !(room.mode === "recorded" && room.headphones !== "yes" && room.call?.connected === true && !echoDismissed);
  }

  function update(): void {
    const screen = roomScreen({ mode: room.mode, fatal: room.fatal, lock: room.lock, loaded: room.session.loaded, status: room.session.status });
    const blocks: Node[] = [];
    if (room.missingFeatures.length > 0) blocks.push(banner("error", t("room.unsupported", { missing: room.missingFeatures.join(", ") }), "unsupported"));
    if (room.fatal === "invalid") blocks.push(banner("error", t(room.recordings.length > 0 ? "room.expired" : "join.invalid"), "fatal"));
    if (room.fatal === "notFound") blocks.push(banner("error", t("join.notFound"), "fatal"));
    if (room.lock === "blocked") {
      blocks.push(h("div", { class: "banner banner-warn", "data-testid": "lock-blocked" }, h("strong", {}, t("room.lock.title")), h("p", {}, t("room.lock.body")), retryLockButton));
    }
    if (room.ended && room.phase !== "setup") blocks.push(banner("info", t("room.ended"), "session-ended"));
    if (room.recoveryPending) blocks.push(banner("info", t("local.recovered", { count: room.recoveredCount }), "recovered"));
    // Somebody who is out of the room has no stream to lose: the removed and left screens say what matters.
    if (!room.online && (screen === "conversation" || screen === "callOnly")) blocks.push(banner("warn", t("err.server"), "offline"));
    for (const notice of room.notices) {
      const el = banner(notice.kind, notice.text, "notice");
      const close = h("button", { type: "button", class: "banner-close", "aria-label": t("common.dismiss") }, "×");
      close.addEventListener("click", () => room.dismissNotice(notice.id));
      el.append(close);
      blocks.push(el);
    }
    setChildren(banners, ...blocks);

    const outside = screen === "lobby" || screen === "removed" || screen === "left";
    const conversation = screen === "conversation";
    const inRoom = conversation || screen === "callOnly";
    membership.el.hidden = !outside;
    callOnlyBanner.hidden = screen !== "callOnly";
    // Without a conversation on the server there are no pictures; say why, so nobody waits for faces and voices that cannot come.
    callOffBanner.hidden = !(inRoom && room.session.loaded && !room.callAvailable && !room.ended);
    callOffTitle.textContent = t("call.off.title");
    callOffBody.textContent = t(room.isHost ? "call.off.host" : "call.off.guest");
    // The notes of the conversation: outside it (a device that only takes part) there is nothing to say about a recording.
    if (!conversation) for (const quiet of [micLostEl, micAlertEl, micWarningEl, echoNote, uploadLine]) quiet.hidden = true;
    if (!(conversation && room.phase === "recording")) liveStorageSlot.hidden = urgentStorageSlot.hidden = true;
    recordingCard.hidden = !(conversation && room.phase === "recording");
    finishedCard.hidden = !(conversation && room.phase === "finished");
    resultsCard.hidden = !(inRoom && room.isHost && room.ended);
    // The conversation exists only when the collector has a LiveKit server; it is independent of the recording phase.
    stage.el.hidden = !(inRoom && room.call !== null && !room.ended);
    // The people panel is the host's moderation desk and everyone's roster; a device that is not recorded sees the conversation card only.
    people.el.hidden = !(conversation || (screen === "callOnly" && room.isHost));
    // Local copies stay reachable (delete; download while the whole recording is still here) even when the token expired, the participant was removed or left.
    localCard.hidden = !(room.mode === "recorded" && room.lock === "held" && screen !== "lobby" && screen !== "loading");
    inviteCard.hidden = true;
    lobbyAlert.el.hidden = !(inRoom && room.isHost);
    // Somebody in the room has the stage until the session ends; then the page of cards (results, uploads, local copies) takes over.
    const onStage = inRoom && !room.ended;
    stageEl.hidden = !onStage;
    roomGrid.hidden = onStage;
    shell.dataset.stage = String(onStage);
    placeChrome(onStage);
    // The stage and the lobby, removed and left screens are one family with the pre-join screen: the dark scene with glass above it.
    shell.dataset.call = String(onStage || outside || screen === "loading");
    if (onStage) {
      place(panel.body("people"), [people.el, inviteCard]);
      place(panel.body("recording"), [take.details, recordingCard, localCard]);
    } else {
      place(sideCol, [inviteCard, people.el, localCard]);
    }

    if (outside) membership.update();
    if (screen === "lobby") updateDevices();
    if (!inRoom) {
      if (!localCard.hidden) updateLocal();
      return;
    }

    if (!stage.el.hidden) stage.update();
    controls.update();
    take.update();
    if (!lobbyAlert.el.hidden) lobbyAlert.update();
    if (conversation) {
      updateNotes();
      if (room.mode === "recorded") updatePrepare(); // the devices popover works in every phase: the devices can be changed between takes
      if (room.phase === "recording") {
        updateRecording();
      } else if (room.phase === "finished") {
        updateFinished();
      }
    }
    if (!resultsCard.hidden) updateResults();
    if (!people.el.hidden) people.update();
    updateLocal();
    updateInvite();
    updateStage(conversation, onStage);
    lane.update();
    document.title = lobbyAlert.title(`${t("room.session", { id: room.sid.slice(0, 8) })} · ${t("brand.name")}`);
  }

  /** The toolbar's panel buttons, the REC badge, and the drawer: which panel exists now, and the devices popover once, while something is still missing. */
  function updateStage(conversation: boolean, onStage: boolean): void {
    recBadge.hidden = room.phase !== "recording";
    available.people = onStage && !people.el.hidden;
    available.recording = onStage && (conversation || take.visible);
    const roster = room.roster;
    const waiting = room.isHost ? roster.filter((entry) => entry.status === "waiting").length : 0;
    const present = roster.filter((entry) => entry.status === "active").length;
    const people_ = panelButtons.get("people");
    if (people_) {
      people_.badge.hidden = present + waiting === 0;
      people_.badge.textContent = String(present);
      people_.badge.dataset.alert = String(waiting > 0);
      people_.button.setAttribute("aria-label", waiting > 0 ? t("panel.people.waiting", { count: waiting }) : t("panel.people"));
    }
    const recording_ = panelButtons.get("recording");
    if (recording_) recording_.button.dataset.live = String(room.phase === "recording");
    // The first time the stage shows and something is missing for the recording (a host who has not allowed the microphone yet), the
    // devices popover opens by itself: it needs the person's own click on "Allow". Never again, so it does not pop up in the middle of a session.
    if (onStage && conversation && !setupOffered) {
      setupOffered = true;
      if (room.phase === "setup" && room.missingToStartKeys.length > 0) controls.openSetup();
    }
    if (panel.open !== null && !available[panel.open]) panel.show(null);
    syncPanelButtons();
  }

  function updatePrepare(): void {
    const missing = room.missingToStart;
    prepareStatus.dataset.ready = String(missing.length === 0);
    prepareStatus.textContent = missing.length === 0 ? t("setup.status.ready") : t("setup.status.missing", { list: missing.join(", ") });
    updateDevices();
    updateHeadphoneTest();
    updateStorage();
  }

  const heading = h("h1", { class: "page-title", "data-testid": "session-id" }, t("room.session", { id: room.sid.slice(0, 8) }));
  // The page of cards: the lobby and the other screens of somebody who is not in the room, and the results after the session.
  const roomGrid = h("div", { class: "room-grid" }, h("div", { class: "main-col" }, finishedCard, resultsCard, membership.el), sideCol);
  const topbar = header();
  const main = h("main", { class: "page room" }, heading, banners, roomGrid, stageEl);
  const shell = h("div", { class: "shell" }, topbar, main);
  const el = shell;

  /**
   * On the stage the page header and the session heading are no bars: they move into the top left islands over the picture (the
   * same elements, so the language buttons and the `session-id` heading keep their place in the page's one copy). Off the stage they
   * go back to the top of the page.
   */
  function placeChrome(onStage: boolean): void {
    if (onStage) {
      place(sessionChip, [heading, sessionCopy]);
      place(topLeft, [topbar, sessionChip]);
      sessionCopy.hidden = inviteLink() === null;
      return;
    }
    if (topbar.parentElement !== shell) shell.prepend(topbar);
    if (heading.parentElement !== main) main.prepend(heading);
  }

  // Elapsed time, the take timer and the clap prompt refresh once a second.
  const ticker = window.setInterval(() => {
    if (!el.isConnected) {
      window.clearInterval(ticker);
      devices.dispose();
      unsubscribePrefs();
      controls.dispose();
      stage.dispose();
      lane.dispose();
      if (copiedTimer !== null) window.clearTimeout(copiedTimer);
      return;
    }
    if (room.phase === "recording") updateRecording();
    take.update();
  }, 1000);

  update();
  return { el, update };
}

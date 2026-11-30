import { MAX_PARTICIPANTS } from "../../shared/protocol.js";
import type { TrackKind } from "../../shared/protocol.js";
import { clientNowMs } from "../lib/clock.js";
import { CallPrefs } from "../lib/call-prefs.js";
import { h, setChildren } from "../lib/dom.js";
import type { LocalRecording } from "../lib/opfs.js";
import type { Room } from "../lib/room.js";
import type { RecorderLike } from "../lib/room-env.js";
import { roomScreen } from "../lib/room-screen.js";
import { segmentNumber } from "../lib/screen-share.js";
import { formatBytes, formatDuration, minutesLeft, plannedBytes, PLANNED_HOURS, storageLevel } from "../lib/storage-math.js";
import { uploadModeLine } from "../lib/upload-view-model.js";
import { getLang, t } from "../i18n/index.js";
import { inviteExpiresAtMs, formatInviteExpiry } from "../lib/invite-expiry.js";
import { callControls } from "./call-toolbar.js";
import { callStage } from "./call-stage.js";
import { drawer, type PanelId } from "./drawer.js";
import { icon, type IconName } from "./icons.js";
import { banner, card, header } from "./layout.js";
import { lobbyBanner } from "./lobby-banner.js";
import { callOnlyNotice, membershipCard } from "./membership-view.js";
import { peoplePanel } from "./people-panel.js";
import { selectOptions } from "./select-options.js";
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
 * state into the DOM. Somebody who is in the room sees the stage: the conversation, an icon toolbar and a side drawer (people,
 * recording, setup); everything else (the lobby, a removed or ended participant, the results) is a page of cards. Controls (inputs, selects, buttons) are created once and
 * re-attached on every update, so focus, open dropdowns and clicks survive the
 * frequent progress updates.
 */
export function roomView(room: Room): { el: HTMLElement; update: () => void } {
  // ---- persistent controls --------------------------------------------------
  const button = (testId: string, classes: string, onclick: () => void): HTMLButtonElement =>
    h("button", { type: "button", class: classes, "data-testid": testId, onclick });
  const checkbox = (id: string, onchange: (checked: boolean) => void): HTMLInputElement => {
    const input = h("input", { type: "checkbox", id, "data-testid": id });
    input.addEventListener("change", () => onchange(input.checked));
    return input;
  };

  const micSelect = h("select", { id: "mic-select", "data-testid": "mic-select" });
  micSelect.addEventListener("change", () => void room.selectMic(micSelect.value));
  const camSelect = h("select", { id: "cam-select", "data-testid": "cam-select" });
  camSelect.addEventListener("change", () => void room.selectCamera(camSelect.value));
  const camCheck = checkbox("want-camera", (checked) => void room.setWantCamera(checked));
  const hpCheck = checkbox("hp-confirm", (checked) => room.setHeadphones(checked ? "yes" : "unset"));
  const consentCheck = checkbox("consent", (checked) => room.setConsent(checked));
  const meterFill = h("div", { class: "meter-fill" });
  const meter = h("div", { class: "meter", role: "meter", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "0" }, meterFill);
  const preview = h("video", { class: "preview", playsinline: true, autoplay: true, "data-testid": "camera-preview" });
  preview.muted = true;

  const allowButton = button("allow-media", "btn btn-primary", () => void room.requestPermissions());
  const hpTestButton = button("hp-test", "btn btn-small", () => void room.runBleedTest());
  const hpSkipButton = button("hp-skip", "btn btn-small btn-ghost", () => room.setHeadphones("skipped"));
  const hpUndoButton = button("hp-undo", "btn btn-small", () => room.setHeadphones("unset"));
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
  const copiedNote = h("span", { class: "hint", role: "status" });
  const inviteUntil = h("p", { class: "hint", "data-testid": "invite-until" });

  // ---- containers -----------------------------------------------------------
  const banners = h("div", { class: "banners" });
  const devicesBody = h("div", { class: "stack" });
  const hpBody = h("div", { class: "stack" });
  const storageBody = h("div", { class: "stack" });
  const recordingBody = h("div", { class: "stack" });
  const trackList = h("ul", { class: "plain-list" });
  const clapSlot = h("div");
  const liveStorageSlot = h("div");
  const finishedBody = h("div", { class: "stack" });
  const resultsList = h("div");
  const localBody = h("ul", { class: "plain-list local-list", "data-testid": "local-recordings" });
  const inviteBody = h("div", { class: "stack" });

  const consentBlock = h(
    "div",
    { class: "stack" },
    h(
      "ul",
      { class: "consent-list" },
      h("li", {}, t("consent.what")),
      h("li", {}, t("consent.where", { host: location.host })),
      h("li", {}, t("consent.visible")),
      h("li", {}, t("consent.local")),
    ),
    h("label", { class: "check", for: "consent" }, consentCheck, h("span", {}, t("consent.check"))),
  );

  const prepareStatus = h("p", { class: "prepare-status", role: "status", "data-testid": "prepare-status" });
  const setupCard = card(
    t("setup.title"),
    h("p", { class: "hint" }, t("setup.lead")),
    prepareStatus,
    h("section", { class: "step" }, h("h3", {}, t("setup.devices.title")), devicesBody),
    h("section", { class: "step" }, h("h3", {}, t("hp.title")), hpBody),
    h("section", { class: "step" }, h("h3", {}, t("st.title")), storageBody),
    h("section", { class: "step" }, h("h3", {}, t("consent.title")), consentBlock),
  );
  setupCard.classList.add("card-secondary");
  setupCard.dataset.testid = "prepare-card";
  const recordingCard = card(t("rec.title"), recordingBody);
  const finishedCard = card(t("fin.title"), finishedBody);
  const resultsCard = card(t("res.title"), h("p", { class: "hint" }, t("res.body")), resultsList);
  const localCard = card(t("local.title"), localBody, h("p", { class: "hint" }, t("local.note")));
  const inviteCard = card(t("room.invite.title"), inviteBody);
  const people = peoplePanel(room);
  const lobbyAlert = lobbyBanner(room);
  const prefs = new CallPrefs(room.sid);
  const panel = drawer();
  const take = takeBar(room, () => panel.show("setup"));
  const membership = membershipCard(room);
  const callOnlyBanner = callOnlyNotice();
  const callOffBanner = h("div", { class: "banner banner-warn", role: "status", "data-testid": "call-off-notice" });
  const callOffTitle = h("strong", {});
  const callOffBody = h("p", {});
  callOffBanner.append(callOffTitle, callOffBody);
  const stage = callStage(room, prefs);
  const controls = callControls(room, prefs, [take.endButton]);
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
  allowButton.textContent = t("setup.allow");
  hpSkipButton.textContent = t("hp.skip");
  hpUndoButton.textContent = t("hp.undo");
  stopButton.textContent = t("rec.stop");
  beepButton.textContent = t("rec.beep");
  highlightButton.textContent = t("rec.highlight");
  highlightButton.title = t("rec.highlightHint");
  beepButton.title = t("rec.beepHint");
  forceButton.textContent = t("res.force");
  refreshButton.textContent = t("res.refresh");
  copyButton.textContent = t("room.invite.copy");
  retryLockButton.textContent = t("room.lock.retry");
  meter.setAttribute("aria-label", t("setup.level"));

  // ---- static layout --------------------------------------------------------
  const micText = h("strong");
  const micAction = h("span");
  const micDismiss = h("button", { type: "button", class: "banner-close", "aria-label": t("common.dismiss"), "data-testid": "mic-warning-dismiss", onclick: () => room.dismissMicWarning() }, "×");
  const micWarningEl = h("div", { class: "banner banner-warn", role: "status", "aria-label": t("mic.warn.group"), "data-testid": "mic-warning" }, micText, " ", micAction, micDismiss);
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
  const uploadLine = h("p", { class: "status-line", role: "status", "data-testid": "upload-mode" });
  const notes = h("div", { class: "stack notes" }, micWarningEl, echoNote, uploadLine);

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
    copiedNote,
  );

  // ---- the stage -------------------------------------------------------------
  // The conversation fills the page; the toolbar is under it and the drawer beside it. The recording state is a chip at the top,
  // not a card: the REC badge says that this device records, the take chip says which take runs and for how long.
  const recBadge = h("span", { class: "rec-badge stage-rec", "data-testid": "rec-badge" }, h("span", { class: "dot-live" }), t("rec.live"));
  recBadge.hidden = true;
  const stageTop = h("div", { class: "stage-top" }, h("div", { class: "stage-chips" }, recBadge, take.status), stage.status);
  const stageView = h("div", { class: "stage-view" }, callOffBanner, stage.el);
  // Everything that asks for attention floats above the toolbar and takes no room from the pictures: the host's lobby alert, the
  // take banner, errors of the conversation, the clap prompt, microphone and storage warnings.
  const toasts = h("div", { class: "stage-toasts" }, lobbyAlert.el, callOnlyBanner, take.alerts, stage.messages, clapSlot, liveStorageSlot, notes);
  const stageMain = h("div", { class: "stage-main" }, stageTop, stageView, toasts);

  const PANELS: [PanelId, IconName, "panel.people" | "panel.recording" | "panel.setup"][] = [
    ["people", "people", "panel.people"],
    ["recording", "record", "panel.recording"],
    ["setup", "setup", "panel.setup"],
  ];
  const panelButtons = new Map<PanelId, { button: HTMLButtonElement; badge: HTMLElement }>();
  for (const [id, iconName, label] of PANELS) {
    const badge = h("span", { class: "tb-badge" });
    badge.hidden = true;
    const button = h("button", { type: "button", class: "tb-btn", "data-testid": `panel-${id}`, "aria-label": t(label), title: t(label), "aria-expanded": "false", onclick: () => panel.toggle(id) }, icon(iconName), badge);
    panelButtons.set(id, { button, badge });
  }
  const toolbar = h(
    "div",
    { class: "toolbar", role: "toolbar", "aria-label": t("call.toolbar"), "data-testid": "toolbar" },
    h("div", { class: "tb-group tb-left" }, take.startButton, take.stopButton),
    controls.el,
    h("div", { class: "tb-group tb-right", role: "group", "aria-label": t("panel.group") }, ...[...panelButtons.values()].map((item) => item.button)),
  );
  const stageEl = h("section", { class: "stage", "data-testid": "stage", "aria-label": t("call.title") }, stageMain, panel.el, toolbar);
  stageEl.hidden = true;
  const available: Record<PanelId, boolean> = { people: false, recording: false, setup: false };
  function syncPanelButtons(): void {
    for (const [id, item] of panelButtons) {
      item.button.hidden = !available[id];
      item.button.setAttribute("aria-pressed", String(panel.open === id));
      item.button.setAttribute("aria-expanded", String(panel.open === id));
    }
  }
  panel.onChange(syncPanelButtons);
  const sideCol = h("div", { class: "side-col" });
  /** Puts `children` into `parent` in order; one that is there already is not touched, so focus and scroll survive updates. */
  function place(parent: HTMLElement, children: readonly HTMLElement[]): void {
    for (const child of children) if (child.parentElement !== parent) parent.append(child);
  }
  let setupOffered = false;

  // ---- update helpers -------------------------------------------------------
  function updateDevices(): void {
    if (room.permission !== "granted") {
      setChildren(
        devicesBody,
        room.permission === "denied" ? banner("error", t("setup.denied"), "permission-denied") : h("p", { class: "hint" }, t("setup.allowHint")),
        room.deviceError ? banner("error", room.deviceError) : null,
        room.permission === "denied" ? null : allowButton,
      );
      return;
    }
    selectOptions(micSelect, room.devices.mics, room.micId, t("setup.mic"));
    selectOptions(camSelect, room.devices.cameras, room.camId, t("setup.camera"));
    camCheck.checked = room.wantCamera;
    if (preview.srcObject !== room.previewCamera) preview.srcObject = room.previewCamera;
    const hasCamera = room.devices.cameras.length > 0;
    setChildren(
      devicesBody,
      room.deviceError ? banner("error", room.deviceError) : null,
      h("label", { for: "mic-select" }, t("setup.mic")),
      micSelect,
      meter,
      h("label", { class: "check", for: "want-camera" }, camCheck, h("span", {}, t("setup.recordCamera"))),
      hasCamera ? h("label", { for: "cam-select" }, t("setup.camera")) : h("p", { class: "hint" }, t("setup.noCameraFound")),
      hasCamera ? camSelect : null,
      room.wantCamera && hasCamera ? preview : null,
    );
  }

  function updateHeadphones(): void {
    hpCheck.checked = room.headphones === "yes";
    hpTestButton.textContent = room.bleedBusy ? t("hp.testing") : t("hp.test");
    hpTestButton.disabled = room.bleedBusy || room.permission !== "granted";
    const bleedKind = room.bleed?.verdict === "bleed" ? "warn" : "info";
    setChildren(
      hpBody,
      h("p", {}, t("hp.body")),
      room.headphones === "skipped"
        ? h("div", { class: "stack" }, banner("warn", t("hp.skipped"), "hp-skipped"), hpUndoButton)
        : h(
            "div",
            { class: "stack" },
            h("label", { class: "check", for: "hp-confirm" }, hpCheck, h("span", {}, t("hp.confirm"))),
            h("p", { class: "hint", "data-testid": "hp-guess" }, t(room.guess.guess === "likely" && !room.headphonesAuto ? "hp.guess.found" : `hp.guess.${room.guess.guess}`, { device: room.guess.matched ?? "" })),
            h("div", { class: "row" }, hpTestButton, hpSkipButton),
            room.permission !== "granted" ? h("p", { class: "hint" }, t("hp.testNeedsMic")) : null,
            room.bleed
              ? banner(bleedKind, room.bleed.verdict === "bleed" ? t("hp.bleed", { db: Math.round(room.bleed.riseDb) }) : t("hp.quiet"), "hp-bleed-result")
              : null,
          ),
    );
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
      h("p", { "data-testid": "storage-line" }, t("st.line", { free: formatBytes(storage.free), quota: formatBytes(storage.quota), hours: PLANNED_HOURS, need: formatBytes(plannedBytes(kinds)) })),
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
      h("div", { class: "muted small" }, `${t("rec.saved", { size: formatBytes(recording.totalBytes) })} · ${t("rec.uploaded", { size: formatBytes(uploaded) })}`),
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
    setChildren(
      liveStorageSlot,
      liveStorage && liveStorage.level !== "ok"
        ? banner(liveStorage.level === "critical" ? "error" : "warn", liveStorage.level === "critical" ? t("st.liveCritical", { free: formatBytes(liveStorage.free), minutes: liveStorage.minutes }) : t("st.liveLow", { free: formatBytes(liveStorage.free), minutes: liveStorage.minutes }), "storage-live")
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
  const localRows = new Map<string, { li: HTMLElement; info: HTMLElement; pill: HTMLElement }>();
  const empty = h("li", { class: "muted" }, t("local.empty"));

  function localRow(rec: LocalRecording): { li: HTMLElement; info: HTMLElement; pill: HTMLElement } {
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
    const created = { li, info, pill };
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
        row.info.textContent = ` ${new Date(rec.meta.startClientMs || Date.now()).toLocaleTimeString(getLang())} · ${formatBytes(rec.totalBytes)}`;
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
    inviteInput.value = `${location.origin}/join/${room.sid}#${token}`;
    const until = inviteExpiresAtMs(token);
    inviteUntil.hidden = until === null;
    if (until !== null) inviteUntil.textContent = t("room.invite.until", { when: formatInviteExpiry(until, getLang()) });
    copyButton.onclick = () => void navigator.clipboard.writeText(inviteInput.value).then(() => (copiedNote.textContent = t("room.invite.copied")));
  }

  function updateNotes(): void {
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
    echoNote.hidden = !(room.mode === "recorded" && room.headphones === "skipped" && room.call?.connected === true && !echoDismissed);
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
    notes.hidden = !conversation;
    setupCard.hidden = !(conversation && room.phase === "setup");
    recordingCard.hidden = !(conversation && room.phase === "recording");
    finishedCard.hidden = !(conversation && room.phase === "finished");
    resultsCard.hidden = !(inRoom && room.isHost && room.ended);
    // The conversation exists only when the collector has a LiveKit server; it is independent of the recording phase.
    stage.el.hidden = !(inRoom && room.call !== null && !room.ended);
    // The people panel is the host's moderation desk and everyone's roster; a device that is not recorded sees the conversation card only.
    people.el.hidden = !(conversation || (screen === "callOnly" && room.isHost));
    // Local copies stay reachable (download, delete) even when the token expired, the participant was removed or left.
    localCard.hidden = !(room.mode === "recorded" && room.lock === "held" && screen !== "lobby" && screen !== "loading");
    inviteCard.hidden = true;
    lobbyAlert.el.hidden = !(inRoom && room.isHost);
    // Somebody in the room has the stage until the session ends; then the page of cards (results, uploads, local copies) takes over.
    const onStage = inRoom && !room.ended;
    stageEl.hidden = !onStage;
    roomGrid.hidden = onStage;
    shell.dataset.stage = String(onStage);
    if (onStage) {
      place(panel.body("people"), [inviteCard, people.el]);
      place(panel.body("recording"), [take.details, recordingCard, localCard]);
      place(panel.body("setup"), [setupCard]);
    } else {
      place(sideCol, [inviteCard, people.el, localCard]);
    }

    if (outside) membership.update();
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
      if (room.phase === "setup") {
        updatePrepare();
      } else if (room.phase === "recording") {
        updateRecording();
      } else {
        updateFinished();
      }
    }
    if (!resultsCard.hidden) updateResults();
    if (!people.el.hidden) people.update();
    updateLocal();
    updateInvite();
    updateStage(conversation, onStage);
    document.title = lobbyAlert.title(`${t("room.session", { id: room.sid.slice(0, 8) })} · ${t("brand.name")}`);
  }

  /** The toolbar's panel buttons, the REC badge, and the drawer: which panel exists now, and the setup panel once, while something is still missing. */
  function updateStage(conversation: boolean, onStage: boolean): void {
    recBadge.hidden = room.phase !== "recording";
    available.people = onStage && !people.el.hidden;
    available.recording = onStage && (conversation || take.visible);
    available.setup = onStage && !setupCard.hidden;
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
    if (onStage && conversation && !setupOffered && room.phase === "setup" && room.missingToStartKeys.length > 0) {
      setupOffered = true;
      panel.show("setup");
    }
    if (panel.open !== null && !available[panel.open]) panel.show(null);
    syncPanelButtons();
  }

  function updatePrepare(): void {
    const missing = room.missingToStart;
    prepareStatus.dataset.ready = String(missing.length === 0);
    prepareStatus.textContent = missing.length === 0 ? t("setup.status.ready") : t("setup.status.missing", { list: missing.join(", ") });
    updateDevices();
    updateHeadphones();
    updateStorage();
  }

  let meterAriaAt = 0;
  const stopLevel = room.onLevel((level) => {
    const percent = Math.round(level * 100);
    meterFill.style.width = `${percent}%`;
    const now = performance.now();
    if (now - meterAriaAt >= 250) {
      meterAriaAt = now;
      meter.setAttribute("aria-valuenow", String(percent));
    }
  });

  const heading = h("h1", { class: "page-title", "data-testid": "session-id" }, t("room.session", { id: room.sid.slice(0, 8) }));
  // The page of cards: the lobby and the other screens of somebody who is not in the room, and the results after the session.
  const roomGrid = h("div", { class: "room-grid" }, h("div", { class: "main-col" }, finishedCard, resultsCard, membership.el), sideCol);
  const shell = h("div", { class: "shell" }, header(), h("main", { class: "page room" }, heading, banners, roomGrid, stageEl));
  const el = shell;

  // Elapsed time, the take timer and the clap prompt refresh once a second.
  const ticker = window.setInterval(() => {
    if (!el.isConnected) {
      window.clearInterval(ticker);
      stopLevel();
      unsubscribePrefs();
      controls.dispose();
      stage.dispose();
      return;
    }
    if (room.phase === "recording") updateRecording();
    take.update();
  }, 1000);

  update();
  return { el, update };
}

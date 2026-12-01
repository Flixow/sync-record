import { h, placeChildren } from "../lib/dom.js";
import type { Room, SetupStep } from "../lib/room.js";
import { formatBytes, formatDuration } from "../lib/storage-math.js";
import { readinessDot, takeBarModel } from "../lib/take-bar-view-model.js";
import { ownProgress } from "../lib/upload-view-model.js";
import { t } from "../i18n/index.js";
import { confirmEndSession } from "./end-session.js";
import { icon } from "./icons.js";

/** Where the focus goes for each step of the setup that can still be missing, first one that exists on the page. */
const SETUP_CONTROLS: Record<SetupStep, readonly string[]> = {
  mic: ["allow-media", "mic-select"],
};

/** Takes the participant to the first thing that is still missing in "Prepare your recording" (the devices popover of the toolbar). */
function focusFirstMissing(steps: readonly SetupStep[], openSetup: () => void): void {
  const first = steps[0];
  if (!first) return;
  openSetup();
  for (const testId of SETUP_CONTROLS[first]) {
    const control = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (!control) continue;
    control.scrollIntoView({ block: "center" });
    control.focus();
    return;
  }
}

/** What the take bar puts on the stage, one element per place it has there. */
export interface TakeBar {
  /** False while the take bar has nothing to say to this person (a device that is not recorded and not the host, an ended session). */
  readonly visible: boolean;
  /** "Start take" and "Stop take" for the toolbar (the host's). */
  startButton: HTMLButtonElement;
  stopButton: HTMLButtonElement;
  /** "End session" for the host's menu. */
  endButton: HTMLButtonElement;
  /** Top-left of the stage, host only, no take running: the steady chip "nothing is being recorded" with the name of the start button. */
  notRecording: HTMLElement;
  /** Top-left of the stage: which take runs and for how long, and what this person is doing in it. */
  status: HTMLElement;
  /** Over the stage: the host's hints before a take and the banner of somebody who is not recording in a running take. */
  alerts: HTMLElement;
  /** The recording panel: who is ready and the upload after a take. */
  details: HTMLElement;
  update: () => void;
}

/**
 * The take bar (ADR 0001, D5): the host's Start take / Stop take with who is ready, what a guest is told while waiting or
 * recording, the banner for somebody who is not recording during a take, and the upload progress after a take. It is no card of
 * its own: each part sits where the stage wants it (see `TakeBar`). Every element is created once and re-attached, so a click or
 * focus survives the once-a-second refresh of the timer. `openSetup` shows the devices popover (for "Finish preparing").
 */
export function takeBar(room: Room, openSetup: () => void): TakeBar {
  const button = (testId: string, classes: string, onclick: () => void): HTMLButtonElement =>
    h("button", { type: "button", class: classes, "data-testid": testId, onclick });

  const startButton = button("start-take", "btn btn-primary tb-take", () => void room.startTake());
  const stopButton = button("stop-take", "btn btn-danger tb-take", () => {
    if (confirm(t("take.stopConfirm"))) void room.stopTake();
  });
  const endButton = button("end-session", "menu-item menu-danger", () => confirmEndSession(room));
  startButton.append(icon("record"), h("span", {}, t("take.start")));
  stopButton.append(icon("stop"), h("span", {}, t("take.stop")));
  endButton.append(h("span", {}, t("rec.end")));

  // The live region carries state changes only ("Take 2 is running"); the timer next to it ticks silently, and it is the only timer.
  const statusLine = h("p", { class: "take-status", role: "status", "data-testid": "take-status" });
  const timer = h("span", { class: "timer take-timer", "data-testid": "take-timer" });
  const ownLine = h("p", { class: "take-own", role: "status", "data-testid": "take-own" });
  const status = h("div", { class: "take-chip glass" }, h("div", { class: "take-head" }, statusLine, timer), ownLine);
  const notRecording = h("p", { class: "not-recording-chip stage-chip glass", role: "status", "data-testid": "not-recording-chip" }, h("span", { class: "ring", "aria-hidden": "true" }), h("span", {}, t("take.idle.chip", { button: t("take.start") })));
  notRecording.hidden = true;
  const speechStart = button("speech-banner-start", "btn btn-primary", () => void room.startTake());
  speechStart.textContent = t("take.start");
  const speechDismiss = h("button", { type: "button", class: "banner-close", "aria-label": t("common.dismiss"), "data-testid": "speech-banner-dismiss", onclick: () => room.dismissSpeechWarning() }, "×");
  const speechBanner = h(
    "div",
    { class: "banner banner-warn", role: "status", "data-testid": "speech-banner" },
    h("strong", {}, t("take.speech.title")),
    h("p", {}, t("take.speech.body", { button: t("take.start") })),
    h("div", { class: "row" }, speechStart),
    speechDismiss,
  );
  speechBanner.hidden = true;
  const hostHint = h("p", { class: "stage-chip glass", "data-testid": "take-hint" });
  const callOnlyHint = h("p", { class: "stage-chip glass", "data-testid": "take-call-only" });
  const longWarning = h("div", { class: "banner banner-warn", role: "status", "data-testid": "take-long" });
  const takeNone = h("p", { class: "hint" }, t("take.none"));

  const bannerStart = button("take-banner-start", "btn btn-primary", () => void room.start());
  const bannerFinish = button("take-banner-finish", "btn", () => focusFirstMissing(room.missingToStartKeys, openSetup));
  bannerFinish.textContent = t("take.banner.finish");
  const bannerTitle = h("strong");
  const bannerMissing = h("p", { "data-testid": "take-banner-missing" });
  // Polite, and static while it is up: the running time is on the clock above, not repeated here every second.
  const takeBanner = h(
    "div",
    { class: "banner banner-warn take-banner", role: "status", "data-testid": "take-banner" },
    bannerTitle,
    bannerMissing,
    h("div", { class: "row" }, bannerFinish, bannerStart),
  );
  const alerts = h("div", { class: "stage-alerts" }, longWarning, speechBanner, hostHint, callOnlyHint, takeBanner);

  const readiness = h("ul", { class: "plain-list readiness", "aria-label": t("take.ready.group"), "data-testid": "take-readiness" });
  const uploadTitle = h("h3", { role: "status" });
  const uploadList = h("ul", { class: "plain-list", "data-testid": "take-uploads-list" });
  const uploads = h("section", { class: "stack", "aria-label": t("take.upload.group"), "data-testid": "take-uploads" }, uploadTitle, uploadList);
  const details = h("div", { class: "stack", "data-testid": "take-card" }, takeNone, readiness, uploads);

  const readinessRows = new Map<string, { li: HTMLElement; name: HTMLElement; text: HTMLElement; dot: HTMLElement }>();
  const uploadRows = new Map<string, HTMLElement>();

  function readinessRow(id: string): { li: HTMLElement; name: HTMLElement; text: HTMLElement; dot: HTMLElement } {
    const cached = readinessRows.get(id);
    if (cached) return cached;
    const dot = h("span", { class: "dot", "aria-hidden": "true" });
    const name = h("span", { class: "roster-name" });
    const text = h("span", { class: "muted small" });
    const li = h("li", { class: "roster-row", "data-testid": `ready-${id}` }, dot, name, text);
    const created = { li, name, text, dot };
    readinessRows.set(id, created);
    return created;
  }

  function uploadRow(key: string): HTMLElement {
    const cached = uploadRows.get(key);
    if (cached) return cached;
    const li = h("li", { class: "small", "data-testid": `take-upload-${key}` });
    uploadRows.set(key, li);
    return li;
  }

  let visible = false;

  function update(): void {
    const nowServerMs = room.serverNowMs();
    const model = takeBarModel({
      viewerIsHost: room.isHost,
      viewerId: room.creds.participantId,
      recordedDevice: room.mode === "recorded",
      active: room.isActive,
      ended: room.ended,
      take: room.session.take,
      roster: room.roster,
      nowServerMs,
      recording: room.recordingKinds.length > 0,
      missingToStart: room.takeNotice?.missing ?? room.missingToStart,
      speechBanner: room.speechWarning,
    });
    visible = model.visible;
    status.hidden = !model.visible;
    alerts.hidden = !model.visible;
    details.hidden = !model.visible;
    startButton.hidden = !model.visible;
    stopButton.hidden = !model.visible;
    endButton.hidden = !model.visible;
    notRecording.hidden = !model.notRecording.chip;
    speechBanner.hidden = !model.notRecording.banner;
    if (!model.visible) return;

    const clock = model.elapsedMs === null ? "" : formatDuration(model.elapsedMs / 1000);
    statusLine.textContent = model.running ? t("take.running", { number: model.runningNumber }) : model.takesDone > 0 ? t("take.done", { count: model.takesDone }) : "";
    statusLine.hidden = statusLine.textContent === "";
    timer.textContent = clock;
    timer.hidden = clock === "";
    takeNone.hidden = !(room.isHost && !model.running && model.takesDone === 0);

    startButton.hidden = !model.host || !model.host.canStart || model.running;
    stopButton.hidden = !model.host || !model.host.canStop;
    endButton.hidden = !model.host;
    hostHint.hidden = !model.host?.hint;
    if (model.host?.hint) hostHint.textContent = t(model.host.hint === "nobodyReady" ? "take.hint.nobodyReady" : "take.hint.someNotReady");
    const callOnly = model.host?.callOnly ?? [];
    callOnlyHint.hidden = callOnly.length === 0;
    if (callOnly.length > 0) callOnlyHint.textContent = callOnly.length === 1 ? t("take.hint.callOnly.one", { name: callOnly[0] ?? "" }) : t("take.hint.callOnly.many", { names: callOnly.join(", ") });
    longWarning.hidden = !(model.host && model.longRunning);
    if (!longWarning.hidden) longWarning.textContent = t("take.long");

    const own = model.own;
    takeBanner.hidden = own.kind !== "banner";
    if (own.kind === "banner") {
      bannerTitle.textContent = t("take.banner.title");
      bannerMissing.textContent = own.missing.length > 0 ? t("take.banner.missing", { list: own.missing.join(", ") }) : t("take.banner.ready", { button: t("take.banner.start") });
      bannerFinish.hidden = own.missing.length === 0;
      bannerStart.textContent = room.starting ? t("start.starting") : t("take.banner.start");
      bannerStart.disabled = own.missing.length > 0 || room.starting;
    }
    ownLine.hidden = own.kind !== "recording" && own.kind !== "waitingForHost";
    if (own.kind === "recording") ownLine.textContent = t("take.recording");
    if (own.kind === "waitingForHost") ownLine.textContent = t("take.waitingForHost");
    status.hidden = statusLine.hidden && timer.hidden && ownLine.hidden;

    // The host sees who is ready; everybody else only sees their own line.
    readiness.hidden = !room.isHost;
    if (room.isHost) {
      for (const row of model.rows) {
        const view = readinessRow(row.participantId);
        view.li.dataset.readiness = row.readiness;
        view.dot.className = `dot ${readinessDot(row.readiness)}`;
        view.name.textContent = row.name;
        view.text.textContent = t(`take.ready.${row.readiness}`);
      }
      placeChildren(readiness, model.rows.map((row) => readinessRow(row.participantId).li));
    }

    // After a take: "Take N saved" with each person's upload (the host sees everybody, a guest only themselves).
    const mine = ownProgress(
      room.recordings.map((rec) => ({ total: rec.totalBytes, uploaded: rec.meta.complete ? rec.totalBytes : room.uploader.statusOf(rec).uploaded, complete: rec.meta.complete })),
    );
    const others = room.isHost ? room.uploads.filter((upload) => upload.participantId !== room.creds.participantId) : [];
    const showUploads = !model.running && model.takesDone > 0 && (mine !== null || others.length > 0);
    uploads.hidden = !showUploads;
    if (showUploads) {
      uploadTitle.textContent = t("take.saved", { number: model.takesDone });
      const rows: HTMLElement[] = [];
      if (mine) {
        const row = uploadRow("mine");
        row.textContent = mine.done ? t("take.upload.mineDone") : t("take.upload.mine", { percent: mine.percent });
        row.dataset.done = String(mine.done);
        rows.push(row);
      }
      for (const upload of others) {
        const row = uploadRow(upload.participantId);
        row.textContent = upload.receiving > 0 ? t("take.upload.other", { name: upload.name, size: formatBytes(upload.bytesReceived) }) : t("take.upload.otherDone", { name: upload.name });
        row.dataset.done = String(upload.receiving === 0);
        rows.push(row);
      }
      placeChildren(uploadList, rows);
    }
  }

  return {
    get visible() {
      return visible;
    },
    startButton,
    stopButton,
    endButton,
    notRecording,
    status,
    alerts,
    details,
    update,
  };
}

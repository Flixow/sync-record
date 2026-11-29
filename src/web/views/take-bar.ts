import { h, placeChildren } from "../lib/dom.js";
import type { Room } from "../lib/room.js";
import { formatBytes, formatDuration } from "../lib/storage-math.js";
import { takeBarModel } from "../lib/take-bar-view-model.js";
import { ownProgress } from "../lib/upload-view-model.js";
import { t } from "../i18n/index.js";
import { card } from "./layout.js";

/**
 * The take bar (ADR 0001, D5): the host's Start take / Stop take with who is ready, what a guest is told while waiting or
 * recording, the banner for somebody who is not recording during a take, and the upload progress after a take. Every element
 * is created once and re-attached, so a click or focus survives the once-a-second refresh of the timer.
 */
export function takeCard(room: Room): { el: HTMLElement; update: () => void } {
  const button = (testId: string, classes: string, onclick: () => void): HTMLButtonElement =>
    h("button", { type: "button", class: classes, "data-testid": testId, onclick });

  const startButton = button("start-take", "btn btn-primary btn-large", () => void room.startTake());
  const stopButton = button("stop-take", "btn btn-danger btn-large", () => {
    if (confirm(t("take.stopConfirm"))) void room.stopTake();
  });
  startButton.textContent = t("take.start");
  stopButton.textContent = t("take.stop");

  // The live region carries state changes only ("Take 2 is running"); the timer next to it ticks silently.
  const statusLine = h("p", { class: "take-status", role: "status", "data-testid": "take-status" });
  const timer = h("span", { class: "timer take-timer", "data-testid": "take-timer" });
  const hostRow = h("div", { class: "row" }, startButton, stopButton);
  const hostHint = h("p", { class: "hint", "data-testid": "take-hint" });
  const longWarning = h("div", { class: "banner banner-warn", role: "status", "data-testid": "take-long" });
  const ownLine = h("p", { class: "take-own", "data-testid": "take-own" });

  const bannerStart = button("take-banner-start", "btn btn-primary", () => void room.start());
  bannerStart.textContent = t("take.banner.start");
  const bannerTitle = h("strong");
  const bannerSince = h("p");
  const bannerMissing = h("p", { "data-testid": "take-banner-missing" });
  const takeBanner = h("div", { class: "banner banner-warn take-banner", role: "alert", "data-testid": "take-banner" }, bannerTitle, bannerSince, bannerMissing, bannerStart);

  const readiness = h("ul", { class: "plain-list readiness", "aria-label": t("take.ready.group"), "data-testid": "take-readiness" });
  const uploadTitle = h("h3", { role: "status" });
  const uploadList = h("ul", { class: "plain-list", "data-testid": "take-uploads-list" });
  const uploads = h("section", { class: "stack", "aria-label": t("take.upload.group"), "data-testid": "take-uploads" }, uploadTitle, uploadList);

  const body = h("div", { class: "stack" }, h("div", { class: "row take-head" }, statusLine, timer), longWarning, hostRow, hostHint, takeBanner, ownLine, readiness, uploads);
  const el = card(t("take.title"), body);
  el.dataset.testid = "take-card";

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

  function update(): void {
    const nowServerMs = room.serverNowMs();
    const model = takeBarModel({
      viewerIsHost: room.isHost,
      recordedDevice: room.mode === "recorded",
      active: room.isActive,
      ended: room.ended,
      take: room.session.take,
      roster: room.roster,
      nowServerMs,
      recording: room.recordingKinds.length > 0,
      missingToStart: room.takeNotice?.missing ?? room.missingToStart,
    });
    el.hidden = !model.visible;
    if (!model.visible) return;

    const clock = model.elapsedMs === null ? "" : formatDuration(model.elapsedMs / 1000);
    statusLine.textContent = model.running ? t("take.running", { number: model.runningNumber }) : model.takesDone > 0 ? t("take.done", { count: model.takesDone }) : room.isHost ? t("take.none") : "";
    timer.textContent = clock;
    timer.hidden = clock === "";

    startButton.hidden = !model.host || !model.host.canStart || model.running;
    stopButton.hidden = !model.host || !model.host.canStop;
    hostRow.hidden = startButton.hidden && stopButton.hidden;
    hostHint.hidden = !model.host?.hint;
    if (model.host?.hint) hostHint.textContent = t(model.host.hint === "nobodyReady" ? "take.hint.nobodyReady" : "take.hint.someNotReady");
    longWarning.hidden = !(model.host && model.longRunning);
    if (!longWarning.hidden) longWarning.textContent = t("take.long", { time: clock });

    const own = model.own;
    takeBanner.hidden = own.kind !== "banner";
    if (own.kind === "banner") {
      bannerTitle.textContent = t("take.banner.title");
      bannerSince.textContent = t("take.banner.since", { time: clock });
      bannerMissing.textContent = own.missing.length > 0 ? t("take.banner.missing", { list: own.missing.join(", ") }) : t("take.banner.ready");
      bannerStart.disabled = own.missing.length > 0 || room.starting;
    }
    ownLine.hidden = own.kind !== "recordingSince" && own.kind !== "waitingForHost";
    // A line that only counts time must not be announced every second; the others are state changes.
    ownLine.setAttribute("aria-live", own.kind === "recordingSince" ? "off" : "polite");
    if (own.kind === "recordingSince") ownLine.textContent = t("take.recordingSince", { time: clock });
    if (own.kind === "waitingForHost") ownLine.textContent = t("take.waitingForHost");

    // The host sees who is ready; everybody else only sees their own line.
    readiness.hidden = !room.isHost;
    if (room.isHost) {
      for (const row of model.rows) {
        const view = readinessRow(row.participantId);
        view.li.dataset.readiness = row.readiness;
        view.dot.className = `dot ${row.readiness === "recording" ? "dot-rec" : row.readiness === "ready" ? "dot-on" : "dot-off"}`;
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

  return { el, update };
}

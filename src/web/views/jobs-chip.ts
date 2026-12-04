// The global jobs chip of the project page, in the step bar row and in every step: "Server: idle", or "Render: Building the video 45% · about 0:15 left ·
// 1 queued". A click opens the list of every job that runs or waits on the server, each with its stage, its time, a bar and its own Cancel.

import type { JobRecord } from "../../shared/project.js";
import { h, placeChildren } from "../lib/dom.js";
import { chipOf, jobLine, jobPercent, jobTitle, liveJobs } from "../lib/jobs-view.js";
import { t } from "../i18n/index.js";

export interface JobsChipDeps {
  /** The name of an approved short by its id (the board knows it); undefined for one it does not know. */
  nameOf(clipId: string): string | undefined;
  /** Cancels a job on the server. */
  cancel(jobId: string): void;
}

export interface JobsChipView {
  el: HTMLElement;
  /** The jobs of the page's state; call it on every change, also of the progress alone. */
  update(jobs: JobRecord[]): void;
  dispose(): void;
}

interface Row {
  el: HTMLElement;
  name: HTMLElement;
  cancel: HTMLButtonElement;
  line: HTMLElement;
  bar: HTMLElement;
  fill: HTMLElement;
}

export function jobsChipView(deps: JobsChipDeps): JobsChipView {
  let jobs: JobRecord[] = [];
  const rows = new Map<string, Row>();

  const spin = h("span", { class: "sp-spin", "aria-hidden": "true", hidden: true });
  const text = h("span", { class: "jobs-chip-text" });
  const button = h("button", { type: "button", class: "jobs-chip", "data-testid": "pj-jobs-chip", "aria-haspopup": "dialog", "aria-expanded": "false", "aria-controls": "pj-jobs-pop", onclick: () => toggle() }, spin, text);
  const empty = h("p", { class: "hint", "data-testid": "pj-jobs-empty" }, t("jobs.pop.empty"));
  const list = h("div", { class: "job-list" });
  const pop = h("div", { class: "jobs-pop", id: "pj-jobs-pop", role: "dialog", "aria-label": t("jobs.pop.title"), "data-testid": "pj-jobs-pop", hidden: true }, h("b", {}, t("jobs.pop.title")), empty, list, h("p", { class: "hint" }, t("jobs.pop.note")));
  const el = h("div", { class: "jobs", "data-testid": "pj-jobs" }, button, pop);

  function makeRow(id: string): Row {
    const name = h("span", { class: "job-name" });
    const cancel = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-jobs-cancel", onclick: () => deps.cancel(id) }, t("pj.cancel"));
    const line = h("span", { class: "job-stage", "data-testid": "pj-jobs-line" });
    const fill = h("div", { class: "bar-fill" });
    const bar = h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, fill);
    const row = h("div", { class: "job-row", "data-testid": "pj-jobs-row", "data-job": id }, name, cancel, line, bar);
    return { el: row, name, cancel, line, bar, fill };
  }

  /** The rows follow the jobs in place: a button the person is pressing is never replaced under the pointer. */
  function syncRows(): void {
    const live = liveJobs(jobs);
    const keep = new Set(live.map((job) => job.id));
    for (const id of [...rows.keys()]) if (!keep.has(id)) rows.delete(id);
    const ordered = live.map((job) => {
      let row = rows.get(job.id);
      if (!row) {
        row = makeRow(job.id);
        rows.set(job.id, row);
      }
      const title = jobTitle(job, deps.nameOf);
      row.name.textContent = title;
      row.cancel.setAttribute("aria-label", t("jobs.cancel", { name: title }));
      row.line.textContent = jobLine(job, live);
      const percent = jobPercent(job);
      row.bar.hidden = job.status === "queued";
      row.bar.toggleAttribute("data-ind", percent === null);
      if (percent === null) row.bar.removeAttribute("aria-valuenow");
      else row.bar.setAttribute("aria-valuenow", String(percent));
      row.fill.style.width = percent === null ? "" : `${percent}%`;
      return row.el;
    });
    placeChildren(list, ordered);
    empty.hidden = live.length > 0;
  }

  const isOpen = (): boolean => !pop.hidden;

  function open(): void {
    syncRows();
    pop.hidden = false;
    button.setAttribute("aria-expanded", "true");
  }

  function close(): void {
    pop.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }

  function toggle(): void {
    if (isOpen()) close();
    else open();
  }

  // outside a click, and Escape (which hands the focus back to the chip), the list closes
  const onPointer = (event: Event): void => {
    if (isOpen() && event.target instanceof Node && !el.contains(event.target)) close();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || !isOpen()) return;
    close();
    button.focus();
  };
  document.addEventListener("pointerdown", onPointer, true);
  document.addEventListener("keydown", onKey);

  function update(next: JobRecord[]): void {
    jobs = next;
    const chip = chipOf(jobs);
    text.textContent = chip.text;
    button.toggleAttribute("data-idle", chip.idle);
    spin.hidden = chip.idle;
    if (isOpen()) syncRows();
  }

  update([]);

  return {
    el,
    update,
    dispose() {
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("keydown", onKey);
    },
  };
}

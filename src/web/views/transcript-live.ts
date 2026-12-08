import type { PartialTranscript } from "../../shared/transcript.js";
import { h } from "../lib/dom.js";
import { formatDuration } from "../lib/storage-math.js";
import { t } from "../i18n/index.js";
import { progressBar } from "./job-status.js";
import type { Stage } from "./stage.js";

/** A pause this long inside one speaker's words starts a new line, like in the finished transcript. */
const TURN_GAP_MS = 2500;

export interface LiveTranscript {
  el: HTMLElement;
  /** Shows the transcript as far as the job has come (null: nothing yet). */
  update: (file: PartialTranscript | null) => void;
  dispose: () => void;
}

/** Share (0..100) of the speech that is decoded, the job's own progress when it has no numbers yet. */
export function livePercent(file: PartialTranscript): number {
  const total = file.progress.speakers.reduce((sum, speaker) => sum + speaker.totalMs, 0);
  const done = file.progress.speakers.reduce((sum, speaker) => sum + speaker.doneMs, 0);
  return total <= 0 ? 0 : Math.min(100, Math.round((done / total) * 100));
}

/**
 * The transcript while the job still runs: a read-only column that fills in as the engine goes, with the progress of each speaker.
 * A click on a word or a line plays from there. Cutting by words only exists on the finished transcript (its words are final then).
 */
export function liveTranscript(stg: Stage): LiveTranscript {
  const head = h("div", { class: "stack" });
  const body = h("div", { class: "transcript", "data-testid": "pj-tr-live-text" });
  const waiting = h("p", { class: "hint", "data-testid": "pj-tr-live-waiting" }, t("flow.tr.liveWaiting"));
  const el = h("div", { class: "stack tr-column", role: "region", "aria-live": "off", "aria-label": t("flow.tr.liveTitle"), "data-testid": "pj-tr-live" }, h("h3", {}, t("flow.tr.liveTitle")), head, h("p", { class: "hint" }, t("flow.tr.liveHint")), waiting, body);

  // what is drawn: the words are only ever appended within one run, so a new answer adds the new words and leaves the drawn ones alone
  let drawnRun: string | null = null;
  let drawn = 0;
  let turn: HTMLElement | null = null;
  let lastPid = "";
  let lastEnd = 0;

  function update(file: PartialTranscript | null): void {
    if (!file) return;
    waiting.hidden = file.words.length > 0;
    const names = new Map(file.speakers.map((speaker) => [speaker.pid, speaker.name]));
    head.replaceChildren(
      h("p", { class: "hint", "data-testid": "pj-tr-live-count" }, t("flow.tr.liveCount", { words: file.words.length, percent: livePercent(file) })),
      ...file.progress.speakers.map((speaker) => {
        const percent = speaker.totalMs <= 0 ? 100 : Math.min(100, Math.round((speaker.doneMs / speaker.totalMs) * 100));
        const name = names.get(speaker.pid) ?? speaker.pid;
        return h("div", { class: "stack", "data-testid": "pj-tr-live-speaker" }, h("span", { class: "hint" }, t("flow.tr.liveSpeaker", { name, percent })), progressBar(percent, name, null));
      }),
    );
    if (file.run !== drawnRun || file.words.length < drawn) {
      body.replaceChildren();
      drawnRun = file.run;
      drawn = 0;
      turn = null;
    }
    if (file.words.length === drawn) return;
    const scroll = el.scrollTop;
    const fresh: HTMLElement[] = [];
    for (let index = drawn; index < file.words.length; index++) {
      const word = file.words[index] as PartialTranscript["words"][number];
      if (!turn || word.pid !== lastPid || word.s - lastEnd > TURN_GAP_MS) {
        const start = word.s;
        turn = h("p", { class: "turn" }, h("button", { type: "button", class: "turn-head", onclick: () => stg.seek(start) }, `${names.get(word.pid) ?? word.pid} · ${formatDuration(word.s / 1000)}`));
        fresh.push(turn);
      }
      const start = word.s;
      turn.append(h("span", { class: "w", onclick: () => stg.seek(start) }, word.t), " ");
      lastPid = word.pid;
      lastEnd = word.e;
    }
    drawn = file.words.length;
    body.append(...fresh);
    el.scrollTop = scroll;
  }

  return { el, update, dispose: () => el.replaceChildren() };
}

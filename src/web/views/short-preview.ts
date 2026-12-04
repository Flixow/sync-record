// The preview column of the Shorts step (the right column): what the open short looks like. "File" plays the rendered MP4 with its download; "Live" is
// the browser's own preview of the short, always on, drawn by the stage (the layout preview with the captions, the hook and the effects over it) and
// driven from here by a small transport. This module is the DOM around that picture: the title and the switch, the frame of the file and of the
// messages (a file that is gone, audio only), the render progress badge, and what sits under the frame. The stage places the four parts.

import type { JobRecord } from "../../shared/project.js";
import { h, placeChildren, setChildren } from "../lib/dom.js";
import { formatClock } from "../lib/time.js";
import { fileMeta, hasFileView, modeOf, type PreviewMode } from "../lib/short-preview-model.js";
import type { OpenShort } from "../lib/shorts-open.js";
import { aboutClock, etaWords, stageWords } from "../lib/shorts-time.js";
import { ACTIVE_JOB } from "../lib/shorts-model.js";
import { jobPercent } from "../lib/jobs-view.js";
import { END_CARD_MS } from "../../shared/effects.js";
import { t } from "../i18n/index.js";
import { banner } from "./layout.js";
import { locate, segmentsLength } from "./caption-overlay.js";
import type { ClipPlayback } from "./stage.js";

/**
 * What the column shows: nothing to show yet ("none"), the rendered file, a message instead of a file ("message": the file is gone), the audio only
 * frame, or the live preview picture ("live", which the stage draws).
 */
export type PreviewView = "none" | "file" | "message" | "audio" | "live";

/** What the transport needs of the stage that plays the short. */
export interface PreviewBridge {
  /** The project has the prepared copies the live preview plays from. */
  media(): boolean;
  /** The project has pictures (a camera or a screen recording), so the live preview has a picture to draw; otherwise it plays the sound only. */
  picture(): boolean;
  /** The short on the picture now: playing, or standing at a moment (`held`); null when none. */
  clip(): ClipPlayback | null;
  onClip(listener: (clip: ClipPlayback | null) => void): () => void;
  /** Called with the project time on every frame of playing and after every move. */
  onTick(listener: (ms: number) => void): () => void;
  /** Plays the open short from where it stands (from its start when it stands at its end). */
  play(): void;
  pause(): void;
  /** Moves the open short to `shortMs` of its own time. */
  seek(shortMs: number): void;
}

export interface ShortPreview {
  /** The title and the File | Live switch. */
  head: HTMLElement;
  /** The frame of the file, of its message and of the audio only picture; goes into the box next to the live picture. */
  frame: HTMLElement;
  /** The render progress over the frame. */
  badge: HTMLElement;
  /** Under the frame: the file's details and downloads, or the transport and the hint. */
  under: HTMLElement;
  /** Shows the open short (null: none); `jobs` are the page's jobs, for the progress of its render. Cheap to call on every progress event. */
  show(open: OpenShort | null, jobs: readonly JobRecord[]): void;
  dispose(): void;
}

const SVG = "http://www.w3.org/2000/svg";

function icon(kind: "play" | "pause"): SVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 14 14");
  svg.setAttribute("aria-hidden", "true");
  const shapes = kind === "play" ? [{ d: "M3 1l10 6-10 6z" }] : [{ x: "2", w: "3.5" }, { x: "8.5", w: "3.5" }];
  for (const shape of shapes) {
    const node = document.createElementNS(SVG, "d" in shape ? "path" : "rect");
    if ("d" in shape) node.setAttribute("d", shape.d);
    else {
      node.setAttribute("x", shape.x);
      node.setAttribute("y", "1");
      node.setAttribute("width", shape.w);
      node.setAttribute("height", "12");
    }
    node.setAttribute("fill", "currentColor");
    svg.append(node);
  }
  return svg;
}

const ARROW_STEP_MS = 1000;

/** The transport under the live preview: play and pause, a strip with one bar per excerpt that the playhead runs over (a click or the arrow keys move it), and the time. */
function transport(bridge: PreviewBridge): { el: HTMLElement; setShort(open: OpenShort): void; dispose(): void } {
  const play = h("button", { type: "button", class: "sp-play", "data-testid": "pj-sp-play", onclick: () => (bridge.clip() && !bridge.clip()?.held ? bridge.pause() : bridge.play()) });
  const playhead = h("span", { class: "sp-ph" });
  const strip = h("div", { class: "sp-scrub", role: "slider", tabindex: "0", "aria-label": t("sp.seek"), "aria-valuemin": "0", "data-testid": "pj-sp-scrub" }, playhead);
  const time = h("span", { class: "sp-time", "data-testid": "pj-sp-time" });
  const el = h("div", { class: "sp-transport", "data-testid": "pj-sp-transport" }, play, strip, time);

  let lengths: number[] = [];
  let endCard = false;
  let stripSig = "";
  let atMs = 0;
  let lastIndex = 0;
  let shownPlaying: boolean | null = null;

  const total = (): number => lengths.reduce((sum, length) => sum + length, 0);

  function layoutStrip(): void {
    const sig = `${lengths.join(",")}|${endCard}`;
    if (sig === stripSig) return;
    stripSig = sig;
    const bars = lengths.map((length) => h("span", { class: "sp-sg", style: `flex:${Math.max(1, length)}` }));
    if (endCard) bars.push(h("span", { class: "sp-sg sp-sg-end", style: `flex:${END_CARD_MS}` }));
    setChildren(strip, ...bars, playhead);
  }

  function paint(): void {
    const clip = bridge.clip();
    const playing = clip !== null && !clip.held;
    play.disabled = !bridge.media();
    if (shownPlaying !== playing) {
      shownPlaying = playing;
      play.setAttribute("aria-label", t(playing ? "sp.pause" : "sp.play"));
      play.dataset.playing = String(playing);
      setChildren(play, icon(playing ? "pause" : "play"));
    }
    const length = total();
    const whole = length + (endCard ? END_CARD_MS : 0);
    const shown = Math.min(atMs, whole);
    const left = whole > 0 ? `calc(${((shown / whole) * 100).toFixed(2)}% - 1px)` : "0";
    const label = `${formatClock(shown)} / ${formatClock(whole)}`;
    // while playing this runs on every frame: only what changed is written
    if (playhead.style.left !== left) playhead.style.left = left;
    if (time.textContent === label) return;
    time.textContent = label;
    strip.setAttribute("aria-valuemax", String(Math.round(whole)));
    strip.setAttribute("aria-valuenow", String(Math.round(shown)));
    strip.setAttribute("aria-valuetext", label);
  }

  /** Where the playhead is on the short, from the project time `ms`. */
  function follow(ms: number): void {
    const clip = bridge.clip();
    if (!clip) return;
    const end = clip.overlay.endElapsedMs;
    if (end !== null) atMs = segmentsLength(clip.segments) + end;
    else {
      const found = locate(clip.segments, ms, lastIndex);
      if (found) {
        lastIndex = found.index;
        atMs = found.at;
      } else if (ms >= (clip.segments.at(-1)?.e ?? 0)) atMs = segmentsLength(clip.segments);
    }
    paint();
  }

  const offClip = bridge.onClip((clip) => {
    if (clip) {
      lengths = clip.segments.map((segment) => segment.e - segment.s);
      endCard = clip.overlay.effects.endCard !== null;
      layoutStrip();
    }
    paint();
  });
  const offTick = bridge.onTick(follow);

  /** Seeks to the pointer's place on the strip; the part after the excerpts is the end card, which has no moment of its own. */
  function seekAt(clientX: number): void {
    const box = strip.getBoundingClientRect();
    const whole = total() + (endCard ? END_CARD_MS : 0);
    if (box.width <= 0 || whole <= 0) return;
    const fraction = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
    bridge.seek(Math.min(total(), fraction * whole));
  }
  strip.addEventListener("pointerdown", (event) => {
    if (!bridge.media()) return;
    strip.setPointerCapture(event.pointerId);
    seekAt(event.clientX);
  });
  strip.addEventListener("pointermove", (event) => {
    if (strip.hasPointerCapture(event.pointerId)) seekAt(event.clientX);
  });
  strip.addEventListener("keydown", (event) => {
    const move = event.key === "ArrowRight" ? ARROW_STEP_MS : event.key === "ArrowLeft" ? -ARROW_STEP_MS : event.key === "Home" ? -Infinity : event.key === "End" ? Infinity : null;
    if (move === null || !bridge.media()) return;
    event.preventDefault();
    bridge.seek(Math.min(total(), Math.max(0, atMs + move)));
  });

  return {
    el,
    setShort(open) {
      // before the stage has a clip for the short the strip shows its excerpts as they are on the timeline
      if (bridge.clip() === null) {
        lengths = open.request.segments.map((segment) => segment.e - segment.s);
        endCard = (open.request.effects?.endCard ?? null) !== null;
        atMs = 0;
        layoutStrip();
      }
      paint();
    },
    dispose() {
      offClip();
      offTick();
    },
  };
}

/** The preview column for the stage's `bridge`; `onView` hears what the column shows (the stage keeps the live picture in step with it). */
export function shortPreview(bridge: PreviewBridge, onView: (view: PreviewView) => void): ShortPreview {
  const head = h("div", { class: "sp-head", "data-testid": "pj-sp-head" });
  const frame = h("div", { class: "sp-frame", "data-testid": "pj-sp-frame" });
  const badgeText = h("span", { class: "sp-badge-text" });
  const badgeFill = h("div", { class: "bar-fill" });
  const badgeBar = h("div", { class: "bar" }, badgeFill);
  const badge = h("div", { class: "sp-badge", "data-testid": "pj-sp-badge", role: "status", hidden: true }, h("span", { class: "sp-spin", "aria-hidden": "true" }), badgeText, badgeBar);
  const under = h("div", { class: "sp-under", "data-testid": "pj-sp-under" });
  const bar = transport(bridge);

  let open: OpenShort | null = null;
  let jobsNow: readonly JobRecord[] = [];
  let view: PreviewView = "none";
  let picked: PreviewMode | null = null;
  /** The pick belongs to one state of one short: a new short, or a new state (rendering, done), starts from the default again. */
  let pickKey = "";
  let headSig = "";
  let frameSig = "";
  let underSig = "";
  let media: HTMLVideoElement | HTMLAudioElement | null = null;
  let mediaUrl = "";

  function pick(mode: PreviewMode): void {
    picked = mode;
    render(open, jobsNow);
  }

  function renderHead(current: OpenShort | null, mode: PreviewMode | "none"): void {
    const sig = `${current?.id ?? ""}|${mode}|${current ? hasFileView(current) : false}`;
    if (sig === headSig) return;
    headSig = sig;
    const toggle = (value: PreviewMode): HTMLElement => h("button", { type: "button", "aria-pressed": String(mode === value), "data-testid": `pj-sp-mode-${value}`, onclick: () => pick(value) }, t(value === "file" ? "sp.mode.file" : "sp.mode.live"));
    setChildren(
      head,
      h("h2", {}, t(mode === "file" ? "sp.title.file" : "sp.title.live")),
      current && hasFileView(current) ? h("span", { class: "sp-seg", role: "group", "aria-label": t("sp.mode.label") }, toggle("file"), toggle("live")) : null,
    );
  }

  /** The element of the rendered file; kept while its URL stays, so an unrelated change of the short never restarts playback. */
  function fileElement(url: string, audio: boolean): HTMLVideoElement | HTMLAudioElement {
    if (media && mediaUrl === url) return media;
    stopMedia();
    mediaUrl = url;
    media = audio
      ? h("audio", { controls: true, preload: "metadata", src: url, "data-testid": "pj-sp-audio" })
      : h("video", { controls: true, playsinline: true, preload: "metadata", src: url, "data-testid": "pj-sp-video" });
    return media;
  }

  function stopMedia(): void {
    if (!media) return;
    media.pause();
    media.removeAttribute("src");
    media.load();
    media = null;
    mediaUrl = "";
  }

  function renderFrame(current: OpenShort | null, active: PreviewView, jobBusy: boolean): void {
    const file = current?.file ?? null;
    const sig = `${active}|${file?.url ?? ""}|${file?.audio ?? ""}|${jobBusy}|${current?.estimateMs ?? ""}|${bridge.picture()}`;
    if (sig === frameSig) return;
    frameSig = sig;
    if (current && active === "file" && file) {
      placeChildren(frame, [fileElement(file.url, file.audio)]);
      return;
    }
    stopMedia();
    if (current && active === "message") {
      setChildren(
        frame,
        h(
          "div",
          { class: "sp-msg", "data-testid": "pj-sp-deleted" },
          h("span", { class: "sp-msg-icon", "aria-hidden": "true" }, "!"),
          h("b", {}, t("sp.deleted.title")),
          h("span", {}, t("sp.deleted.body")),
          h("span", {}, t("sp.deleted.saved")),
          h("button", { type: "button", class: "btn btn-primary", disabled: jobBusy, "data-testid": "pj-sp-rerender", onclick: () => current.render() }, t("sh.render.again", { time: aboutClock(current.estimateMs) })),
        ),
      );
    } else if (active === "audio") {
      const audioShort = current?.audio === true || file?.audio === true;
      setChildren(
        frame,
        h(
          "div",
          { class: "sp-msg sp-audio", "data-testid": "pj-sp-audio-only" },
          audioShort ? h("b", {}, t("sp.audioOnly.title")) : null,
          h("span", {}, t(audioShort ? "sp.audioOnly.sub" : "sp.live.noPicture")),
        ),
      );
    } else {
      setChildren(frame);
    }
  }

  function renderUnder(current: OpenShort | null, active: PreviewView, jobBusy: boolean): void {
    const file = current?.file ?? null;
    const sig = `${active}|${file?.url ?? ""}|${file?.srtUrl ?? ""}|${current?.changed ?? ""}|${jobBusy}|${current?.estimateMs ?? ""}|${file?.bytes ?? ""}|${current ? JSON.stringify(current.request.segments) : ""}|${(current?.request.effects?.endCard ?? null) !== null}`;
    if (sig === underSig) return;
    underSig = sig;
    if (!current || active === "none") {
      setChildren(under, h("p", { class: "hint", "data-testid": "pj-sp-none" }, t("sp.none")));
    } else if (active === "file" && file) {
      const changed = current.changed
        ? banner("warn", t("sp.changed"), "pj-sp-changed")
        : null;
      if (changed) changed.append(" ", h("button", { type: "button", class: "link-button", disabled: jobBusy, "data-testid": "pj-sp-rerender-link", onclick: () => current.render() }, t("sp.rerender")));
      setChildren(
        under,
        changed,
        h("span", { class: "sp-meta", "data-testid": "pj-sp-meta" }, fileMeta(file, Date.now())),
        h(
          "div",
          { class: "row sp-actions" },
          h("a", { class: "btn btn-primary", download: file.downloadName, href: file.url, "data-testid": "pj-sh-download" }, t(file.audio ? "sp.download.audio" : "sp.download.video")),
          file.srtUrl ? h("a", { class: "link-button", download: file.srtName, href: file.srtUrl, "data-testid": "pj-sh-srt" }, t("sp.srt")) : null,
        ),
      );
    } else if (active === "message") {
      setChildren(under, h("span", { class: "sp-meta", "data-testid": "pj-sp-deleted-note" }, t("sp.deleted.live")));
    } else if (active === "live" || active === "audio") {
      bar.setShort(current);
      setChildren(under, bar.el, h("p", { class: "sp-hint", "data-testid": "pj-sp-hint" }, t("sp.live.hint")));
    } else {
      setChildren(under);
    }
  }

  function renderBadge(job: JobRecord | undefined, active: PreviewView): void {
    // the progress of the render sits over the live picture only: the file is the older render
    const show = job !== undefined && (active === "live" || active === "audio");
    badge.hidden = !show;
    if (!show || !job) return;
    badgeText.textContent = stageWords(job);
    badge.title = etaWords(job);
    const percent = jobPercent(job);
    badgeBar.toggleAttribute("data-ind", percent === null);
    badgeFill.style.width = percent === null ? "" : `${percent}%`;
  }

  function render(current: OpenShort | null, jobs: readonly JobRecord[]): void {
    const key = current ? `${current.id}|${current.state}` : "";
    if (key !== pickKey) {
      pickKey = key;
      picked = null;
    }
    const mode = current ? modeOf(current, picked) : "none";
    // an open short's job as the page knows it now (progress arrives more often than the board reports a change)
    const known = current?.job;
    const job = known ? (jobs.find((item) => item.id === known.id) ?? known) : undefined;
    const jobBusy = job !== undefined && ACTIVE_JOB.has(job.status);
    let next: PreviewView;
    if (!current) next = "none";
    else if (mode === "file") next = current.file ? "file" : "message";
    else next = current.audio === true || current.file?.audio === true || !bridge.picture() ? "audio" : "live";
    renderHead(current, mode);
    renderFrame(current, next, jobBusy);
    renderUnder(current, next, jobBusy);
    renderBadge(jobBusy ? job : undefined, next);
    if (next !== view) {
      view = next;
      onView(view);
    }
  }

  render(null, jobsNow);

  return {
    head,
    frame,
    badge,
    under,
    show(next, jobs) {
      open = next;
      jobsNow = jobs;
      render(next, jobs);
    },
    dispose() {
      stopMedia();
      bar.dispose();
    },
  };
}

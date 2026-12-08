import { keptDuration, toOutput, type Edl, type Range } from "../../shared/edl.js";
import { END_CARD_MS } from "../../shared/effects.js";
import { estimateConformMs } from "../../shared/render-estimate.js";
import { excerptPieces } from "../../shared/segments.js";
import type { TranscriptWord } from "../../shared/transcript.js";
import type { Aspect } from "../../shared/layout.js";
import type { JobRecord, ProjectFile } from "../../shared/project.js";
import { h, setChildren } from "../lib/dom.js";
import { EditState } from "../lib/edit-state.js";
import { FollowSwitch } from "../lib/follow-scroll.js";
import { jobPercent } from "../lib/jobs-view.js";
import { historyKey } from "../lib/keys.js";
import { isBenignPlayError, watchMedia } from "../lib/media-watch.js";
import type { EdlFile, ProjectApi } from "../lib/project-api.js";
import { attachSkipPlayer, type SkipPlayer } from "../lib/skip-player.js";
import { ACTIVE_JOB } from "../lib/shorts-model.js";
import type { OpenShort } from "../lib/shorts-open.js";
import { aboutClock, etaWords, stageWords } from "../lib/shorts-time.js";
import { formatClock } from "../lib/time.js";
import { t } from "../i18n/index.js";
import { buildOverlayModel, locate, NO_PREVIEW_EFFECTS, projectTime, segmentsLength, shortTime, type ClipOverlayModel, type PreviewEffects } from "./caption-overlay.js";
import { banner } from "./layout.js";
import { shortPreview, type PreviewBridge, type PreviewView } from "./short-preview.js";
import { combinePeaks, timeline, type Timeline } from "./timeline.js";

export interface Stage {
  el: HTMLElement;
  /** The element the layout preview goes into (above the player). */
  previewSlot: HTMLElement;
  audio: HTMLAudioElement;
  player: SkipPlayer;
  edit: EditState;
  tl: Timeline;
  /** The "Follow playback" checkbox: with it off the timeline and the transcript stay where the user left them. */
  follow: FollowSwitch;
  durationMs: number;
  /** Moves the playhead (a position inside a removed range lands after it) and refreshes everything that follows it. Ends a clip preview, except the one the Shorts step holds: that one only moves inside its short. */
  seek(ms: number): void;
  /** Called after the playhead was moved on purpose (timeline, a word, a scene, a clip), not for the player's own jumps over cuts. */
  onSeek(listener: (ms: number) => void): () => void;
  /**
   * Plays the short in `request` in the browser: its segments in order (a jump over what lies between them, no server render),
   * stopping at the end of the last one, with the picture of the layout preview shown in `aspect` (9:16 for a short) and the
   * overlay of the captions and the hook card over it. The picture goes back to the saved shape at the end, on `stopClip`, on a
   * pause or a seek. Without pictures it only plays the audio. Brings the preview into view if it is off screen.
   */
  playClip(request: ClipRequest, aspect: Aspect): void;
  /** Stops a clip preview and restores the saved shape; does nothing when none is playing. */
  stopClip(): void;
  /**
   * Called at once and on every change with the clip preview that shows now, or null. A clip that is `held` stands at a moment (paused): the
   * Shorts step keeps its open short on the picture that way, so the shape and the overlay stay while nothing plays.
   */
  onClip(listener: (clip: ClipPlayback | null) => void): () => void;
  /** Plays the whole edited program from its start with the picture in the saved shape. Brings the preview into view if it is off screen. */
  playFromStart(): void;
  /** The prepared media came or went (after an export, or prepared again): the player follows without losing the cuts. */
  setMedia(project: ProjectFile): void;
  /** Called with the playhead position on every frame while playing and after every seek or edit. */
  onTick(listener: (ms: number) => void): () => void;
  /** The jobs of the page, on every change (also of their progress alone): the stage shows the progress of preparing the preview files and of the open short's render. */
  update(jobs: JobRecord[]): void;
  /**
   * The Shorts step's mode of the column: shows the open short (null: none open, or another step) as the rendered file or as an always-on live
   * preview of the short, with a small transport; see `short-preview.ts`. The live preview is held on the picture while nothing plays.
   */
  showShort(open: OpenShort | null): void;
  /** Saves what is pending. */
  flush(): Promise<void>;
  dispose(): void;
}

/** What the page lets the stage start and stop on the server (the page's `run` carries the error and the refresh). */
export interface StageOptions {
  /** Starts preparing the preview files again (the conform job). */
  prepare(): void;
  /** Cancels a job. */
  cancel(jobId: string): void;
}

/** What the panel asks the stage to preview: one short, as the segments it is made of (project timeline, in playing order). */
export interface ClipRequest {
  /** Names the short (the panel tells its buttons apart by it). */
  key: string;
  segments: Range[];
  /** The transcript words of the recording; the overlay lays out those of the segments. */
  words: TranscriptWord[];
  hook: string | null;
  /** The caption style of the render, or null for none. */
  captionStyle: string | null;
  /** The effects the render would apply (none when absent); the preview draws them as it can. */
  effects?: PreviewEffects;
}

/** A short that is being played as a preview: the segments left after the episode's cuts, the shape of the picture and what is drawn over it. */
export interface ClipPlayback {
  key: string;
  segments: Range[];
  aspect: Aspect;
  overlay: ClipOverlayModel;
  /** The short stands at a moment (paused, or at its end) instead of playing: the picture shows it, the overlay is drawn for that moment. */
  held: boolean;
}

/** What makes a held short's picture different: a change of any of it re-poses the short (the words are compared by identity). */
const poseOf = (request: ClipRequest): string => JSON.stringify([request.segments, request.hook, request.captionStyle, request.effects ?? null]);

/** The project has a camera or a screen recording: the live preview of a short has a picture to draw. */
const hasPicture = (project: ProjectFile): boolean => project.sources.some((source) => source.hasVideo && (source.kind === "camera" || source.kind === "screen"));

/**
 * The player of the project page: one audio element on the mix, the skip logic over the cut list, the timeline strip,
 * the edit state with its undo/redo and the position readouts. The transcript and the layout preview follow it.
 * In the Shorts step the same column is the preview of the open short (see `showShort`).
 */
export function stage(api: ProjectApi, project: ProjectFile, saved: EdlFile, options: StageOptions): Stage {
  const durationMs = project.durationMs;
  const edit = new EditState(api, durationMs, saved);
  // the mix is addressed with the time of its last preparation, so that a prepared-again file is not taken from the cache
  const mediaOf = (current: ProjectFile): string | null => (current.mixProxy ? `${api.mediaUrl(current.mixProxy)}&v=${current.conform.atMs ?? 0}` : null);
  const mediaKey = (current: ProjectFile): string | null => (current.mixProxy ? `${current.mixProxy}|${current.conform.atMs ?? 0}` : null);
  let media = mediaOf(project);
  let mediaId = mediaKey(project);
  const audio = h("audio", { controls: true, preload: "metadata", "data-testid": "pj-player", src: media ?? undefined });
  const player = attachSkipPlayer(audio, () => edit.edl);
  const listeners = new Set<(ms: number) => void>();
  const seekListeners = new Set<(ms: number) => void>();
  const clipListeners = new Set<(clip: ClipPlayback | null) => void>();
  let clip: ClipPlayback | null = null;
  /** The segment of `clip` that plays now. */
  let clipIndex = 0;
  /** The end card holds the picture after the last excerpt: when it appeared (performance.now), and the frame that drives it. */
  let endCardAt: number | null = null;
  let endFrame = 0;
  let disposed = false;
  let jobs: JobRecord[] = [];
  /** The open short of the Shorts step and what the column shows of it. */
  let shortOpen: OpenShort | null = null;
  let spView: PreviewView = "none";
  /** The short whose live preview is held on the picture (null: none is), and what its pose was made of. */
  let heldRequest: ClipRequest | null = null;
  let poseSig = "";
  let poseEdl: Edl | null = null;
  let pictures = hasPicture(project);

  const tl = timeline({ durationMs, highlights: project.highlights.map((highlight) => highlight.atMs), onSeek: (ms) => seek(ms) });
  const position = h("span", { class: "hint", "data-testid": "pj-ed-pos" });
  const kept = h("span", { "data-testid": "pj-ed-kept" });
  const saveStatus = h("span", { class: "pill", "data-testid": "pj-ed-save" });
  const conflictHost = h("div");
  const undoButton = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-ed-undo", onclick: () => edit.undo() }, t("pj.ed.undo"));
  const redoButton = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-ed-redo", onclick: () => edit.redo() }, t("pj.ed.redo"));

  /** After the last excerpt the end card stays over the picture for as long as the render's card lasts, then the preview ends. The sound is stopped meanwhile (the card is silent). */
  function holdEndCard(mine: ClipPlayback): void {
    if (endCardAt !== null) return;
    endCardAt = performance.now();
    const step = (): void => {
      endFrame = 0;
      if (clip !== mine || endCardAt === null || disposed) return;
      const elapsed = performance.now() - endCardAt;
      if (elapsed >= END_CARD_MS) return endClip();
      mine.overlay.endElapsedMs = elapsed;
      for (const listener of [...listeners]) listener((mine.segments.at(-1)?.e ?? 0) + elapsed);
      endFrame = requestAnimationFrame(step);
    };
    step();
  }

  function setClip(next: ClipPlayback | null): void {
    if (next === clip) return;
    cancelAnimationFrame(endFrame);
    endFrame = 0;
    endCardAt = null;
    clip = next;
    for (const listener of [...clipListeners]) listener(clip);
  }

  /** A clip preview ends: the picture goes back to the saved shape, or (in the Shorts step) the short stays on it at its last moment. */
  function endClip(): void {
    if (heldRequest) holdAtEnd();
    else setClip(null);
  }

  /** The playing short stands where it is (a pause by the user, or the page's own pause). */
  function holdHere(): void {
    if (!clip || clip.held) return;
    if (heldRequest) setClip({ ...clip, held: true });
    else setClip(null);
  }

  function holdAtEnd(): void {
    const mine = clip;
    const last = mine?.segments.at(-1);
    if (!mine || !last) return;
    mine.overlay.endElapsedMs = null;
    clipIndex = mine.segments.length - 1;
    setClip({ ...mine, held: true });
    moveTo(Math.max(last.s, last.e - 1));
  }

  function refresh(): void {
    let ms = audio.currentTime * 1000;
    // a clip preview jumps to its next segment at the end of one and stops at the end of the last; a held one stands still
    while (clip && !clip.held) {
      const segment = clip.segments[clipIndex] as Range;
      if (ms < segment.e) break;
      const next = clip.segments[clipIndex + 1];
      if (!next) {
        if (clip.overlay.effects.endCard) holdEndCard(clip);
        else endClip();
        audio.pause();
        // a short that ended into its held last moment moved the playhead itself
        if (clip?.held) ms = audio.currentTime * 1000;
        break;
      }
      clipIndex += 1;
      player.seek(next.s);
      ms = next.s;
    }
    tl.setPlayhead(ms);
    position.textContent = t("pj.ed.position", { pos: formatClock(ms), edited: formatClock(toOutput(edit.edl, ms)) });
    for (const listener of [...listeners]) listener(ms);
  }

  /** Moves the playhead without touching a clip preview (the callers decide what happens to it). */
  function moveTo(ms: number): void {
    player.seek(Math.max(0, ms));
    refresh();
    for (const listener of [...seekListeners]) listener(ms);
  }

  function seek(ms: number): void {
    if (heldRequest && clip) {
      // the Shorts step: the playhead stays inside the open short
      const found = locate(clip.segments, ms);
      if (found) {
        clipIndex = found.index;
        moveTo(ms);
      }
      return;
    }
    setClip(null);
    moveTo(ms);
  }

  /** The picture is what the user wants to see when a preview starts: bring it into view once, only when it is off screen. */
  function showPreview(): void {
    (previewSlot.hasChildNodes() ? previewSlot : el).scrollIntoView({ block: "nearest" });
  }

  /** A short as the stage plays it: the pieces left after the episode's cuts, with how many belong to each excerpt (a join with a transition is between excerpts only). */
  function clipFor(request: ClipRequest, aspect: Aspect, held: boolean): ClipPlayback | null {
    const { pieces: segments, sizes } = excerptPieces(request.segments, edit.edl);
    if (segments.length === 0) return null;
    return { key: request.key, segments, aspect, held, overlay: buildOverlayModel(request.words, segments, request.captionStyle, request.hook, request.effects ?? NO_PREVIEW_EFFECTS, sizes) };
  }

  function playClip(request: ClipRequest, aspect: Aspect): void {
    setClip(null);
    const mine = clipFor(request, aspect, false);
    const first = mine?.segments[0];
    if (!mine || !first) return;
    moveTo(first.s);
    clipIndex = 0;
    setClip(mine);
    showPreview();
    void audio.play().catch((error) => {
      reportPlayError(error);
      if (clip === mine) holdHere();
    });
  }

  function stopClip(): void {
    if (!clip) return;
    setClip(null);
    audio.pause();
  }

  function playFromStart(): void {
    setClip(null);
    moveTo(0);
    showPreview();
    void audio.play().catch(reportPlayError);
  }

  /** The Shorts step's transport: play the held short from where it stands, from its start when it stands at its end. */
  function resumeShort(): void {
    const request = heldRequest;
    if (!request || media === null) return;
    if (!clip) holdClip(request, 0);
    const current = clip;
    if (!current || !current.held) return;
    const total = segmentsLength(current.segments);
    const at = shortTime(current.segments, audio.currentTime * 1000, clipIndex) ?? 0;
    const start = projectTime(current.segments, at >= total - 50 ? 0 : at);
    if (!start) return;
    clipIndex = start.index;
    setClip({ ...current, held: false });
    moveTo(start.ms);
    void audio.play().catch((error) => {
      reportPlayError(error);
      holdHere();
    });
  }

  function pauseShort(): void {
    if (endCardAt !== null) holdAtEnd();
    else {
      audio.pause();
      holdHere();
    }
  }

  /** The Shorts step's transport: moves the open short to `shortMs` of its own time (a playing short goes on playing from there). */
  function seekShort(shortMs: number): void {
    if (!clip) return;
    const found = projectTime(clip.segments, shortMs);
    if (!found) return;
    if (endCardAt !== null) {
      clip.overlay.endElapsedMs = null;
      setClip({ ...clip, held: true });
    }
    clipIndex = found.index;
    moveTo(found.ms);
  }

  /** The request's short as the held picture, at `shortMs` of its own time (its first moment by default). */
  function holdClip(request: ClipRequest, shortMs: number): void {
    audio.pause();
    const mine = clipFor(request, "9:16", true);
    const start = mine ? projectTime(mine.segments, shortMs) : null;
    heldRequest = request;
    poseSig = poseOf(request);
    poseEdl = edit.edl;
    if (!mine || !start) {
      setClip(null);
      return;
    }
    clipIndex = start.index;
    setClip(mine);
    moveTo(start.ms);
  }

  /**
   * Keeps the live preview of the open short on the picture, in step with what the column shows: held at the short's first moment when it is
   * opened, redrawn in place when its settings or the episode's cuts change (it stays at its moment when that is still inside), released when the
   * file or nothing is shown, or the project has no preview files.
   */
  function syncHeld(): void {
    const open = shortOpen;
    const live = open !== null && (spView === "live" || spView === "audio") && media !== null;
    if (!open || !live) {
      if (heldRequest) {
        heldRequest = null;
        poseSig = "";
        audio.pause();
        setClip(null);
      }
      return;
    }
    const request = open.request;
    if (heldRequest?.key === request.key) {
      if (poseSig === poseOf(request) && poseEdl === edit.edl && heldRequest.words === request.words) {
        heldRequest = request;
        return;
      }
      const mine = clipFor(request, "9:16", clip?.held ?? true);
      const found = mine && clip ? locate(mine.segments, audio.currentTime * 1000) : null;
      if (mine && found) {
        heldRequest = request;
        poseSig = poseOf(request);
        poseEdl = edit.edl;
        clipIndex = found.index;
        setClip(mine);
        refresh();
        return;
      }
    }
    holdClip(request, 0);
  }

  let frame = 0;
  const loop = (): void => {
    frame = 0;
    refresh();
    if (!audio.paused && !audio.ended && !disposed) frame = requestAnimationFrame(loop);
  };
  const startLoop = (): void => {
    if (frame === 0) frame = requestAnimationFrame(loop);
  };
  audio.addEventListener("playing", startLoop);
  audio.addEventListener("timeupdate", refresh);
  audio.addEventListener("seeked", refresh);
  // a pause by the user (or the end of the recording) ends a clip preview; the end of the clip itself is handled in `refresh`
  audio.addEventListener("pause", () => {
    if (endCardAt === null) holdHere();
  });
  audio.addEventListener("loadedmetadata", refresh);

  // The waveform comes from the peaks of every audio track; the strip stays empty when they are not there (removed media).
  const peakFiles = project.sources.flatMap((source) => (source.audio ? [source.audio.peaks] : []));
  void Promise.allSettled(peakFiles.map((file) => api.peaks(file))).then((results) => {
    if (disposed) return;
    const tracks = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    if (tracks.length > 0) tl.setPeaks(combinePeaks(tracks));
  });

  let shownEdl: Edl | null = null;
  function onEdit(): void {
    saveStatus.setAttribute("data-status", edit.status);
    saveStatus.textContent = t(`pj.ed.save.${edit.status}`);
    saveStatus.className = `pill pill-${edit.status === "saved" ? "ok" : edit.status === "error" ? "failed" : "pending"}`;
    setChildren(conflictHost, edit.conflict ? banner("warn", t("pj.ed.conflict"), "pj-ed-conflict") : null);
    undoButton.disabled = !edit.canUndo;
    redoButton.disabled = !edit.canRedo;
    if (edit.edl === shownEdl) return;
    shownEdl = edit.edl;
    tl.setRemoved(edit.edl.removed);
    const keptMs = keptDuration(edit.edl, durationMs);
    kept.textContent = t("pj.ed.kept", { kept: formatClock(keptMs), total: formatClock(durationMs), cut: formatClock(durationMs - keptMs) });
    kept.setAttribute("data-kept-ms", String(keptMs));
    kept.setAttribute("data-total-ms", String(durationMs));
    refresh();
    // the cuts of the episode are part of what a short plays: the held picture follows them
    if (heldRequest) syncHeld();
  }
  const unsubscribe = edit.subscribe(onEdit);

  // Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z and Ctrl+Y undo and redo the cuts; a focused layout panel takes the keys before they get here.
  const onKey = (event: KeyboardEvent): void => {
    const action = historyKey(event);
    if (!action) return;
    event.preventDefault();
    if (action === "undo") edit.undo();
    else edit.redo();
  };
  document.addEventListener("keydown", onKey);
  const onLeave = (): void => edit.saveOnLeave();
  window.addEventListener("pagehide", onLeave);

  // No preview files (after an export, or never prepared): the recovery block. It asks, with the estimate, and while the job runs it shows its progress.
  const prepareButton = h("button", { type: "button", class: "btn btn-primary", "data-testid": "pj-ed-prepare", onclick: () => options.prepare() }, t("sh.prepare.button", { time: aboutClock(estimateConformMs(durationMs)) }));
  const ask = h(
    "div",
    { class: "sp-nm-ask" },
    h("span", { class: "sp-msg-icon", "aria-hidden": "true" }, "!"),
    h("b", {}, t("sp.nomedia.title")),
    h("span", {}, t("sp.nomedia.body")),
    prepareButton,
    h("span", { class: "sp-note" }, t("sp.nomedia.note")),
  );
  const prepLine = h("span", { "data-testid": "pj-ed-prep-progress" });
  const prepFill = h("div", { class: "bar-fill" });
  const prepBar = h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, prepFill);
  let preparingId = "";
  const prepCancel = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-ed-prep-cancel", onclick: () => options.cancel(preparingId) }, t("pj.cancel"));
  const busy = h("div", { class: "sp-nm-busy", hidden: true }, h("span", { class: "sp-spin", "aria-hidden": "true" }), h("b", {}, t("sp.preparing")), prepLine, prepBar, prepCancel);
  const noMedia = h("div", { class: "sp-nomedia", "data-testid": "pj-ed-nomedia", hidden: media !== null }, ask, busy);

  /** Shows the question, or the progress of the conform job that answers it. The elements stay, so a click on Cancel is never lost to a repaint. */
  function paintNoMedia(): void {
    const job = jobs.find((item) => item.kind === "conform" && ACTIVE_JOB.has(item.status));
    ask.hidden = job !== undefined;
    busy.hidden = job === undefined;
    if (!job) return;
    preparingId = job.id;
    prepLine.textContent = [stageWords(job), etaWords(job)].filter((part) => part !== "").join(" · ");
    const percent = jobPercent(job);
    prepBar.toggleAttribute("data-ind", percent === null);
    if (percent === null) prepBar.removeAttribute("aria-valuenow");
    else prepBar.setAttribute("aria-valuenow", String(percent));
    prepFill.style.width = percent === null ? "" : `${percent}%`;
  }

  const bridge: PreviewBridge = {
    media: () => media !== null,
    picture: () => pictures,
    clip: () => clip,
    onClip(listener) {
      clipListeners.add(listener);
      return () => clipListeners.delete(listener);
    },
    onTick(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    play: resumeShort,
    pause: pauseShort,
    seek: seekShort,
  };
  const sp = shortPreview(bridge, (view) => {
    spView = view;
    syncView();
    syncHeld();
  });

  const previewSlot = h("div", { "data-sp-slot": "" });
  // the box: the layout preview, the frame of the file and its messages, and the render's badge share one place; the view decides which is shown
  const box = h("div", { class: "sp-box" }, previewSlot, sp.frame, sp.badge);
  // The player says what it is doing: a mix that is still loading or that did not load must not look like an empty recording (0:00 / 0:00).
  const stateText = h("span", {});
  const retryButton = h("button", { type: "button", class: "btn btn-small", hidden: true, "data-testid": "pj-player-retry", onclick: () => void retryPlayer() }, t("pj.player.retry"));
  const playerState = h("div", { class: "media-state", role: "status", "data-state": "ok", "data-testid": "pj-player-state" }, stateText, retryButton);
  const watch = watchMedia(audio, (state) => {
    playerState.dataset.state = state;
    stateText.textContent = state === "loading" ? t("pj.player.loading") : state === "failed" ? t("pj.player.failed") : "";
    retryButton.hidden = state !== "failed";
  });
  if (media !== null) watch.monitor.start();

  /** Loads `url` into the player and puts the playhead back at `at` once the metadata is there. */
  function loadAudio(url: string, at: number): void {
    watch.monitor.start();
    audio.src = url;
    audio.addEventListener(
      "loadedmetadata",
      () => {
        audio.currentTime = at;
      },
      { once: true },
    );
    audio.addEventListener("loadedmetadata", syncHeld, { once: true });
  }

  let retrying = false;
  /** Loads the mix again, also from the same address: with a renewed media token when the server refused the old one. */
  async function retryPlayer(): Promise<void> {
    const current = audio.getAttribute("src");
    if (!current || retrying) return;
    retrying = true;
    const id = mediaId;
    const at = audio.currentTime;
    watch.monitor.start();
    try {
      const url = await api.retryMediaUrl(current);
      // the mix was replaced while the token was being checked: the new copy is already loading
      if (disposed || id !== mediaId) return;
      media = url;
      loadAudio(url, at);
    } finally {
      retrying = false;
    }
  }

  /** A refused `play()` that is not the person's pause or the browser waiting for a click means the mix cannot play. */
  function reportPlayError(error: unknown): void {
    if (media !== null && !isBenignPlayError(error)) watch.monitor.fail();
  }

  const el = h(
    "div",
    { class: "stack", "data-testid": "pj-stage", "data-sp-view": "none" },
    box,
    sp.head,
    sp.under,
    audio,
    playerState,
    noMedia,
    h("div", { class: "row editor-status" }, position, kept, h("div", { class: "row editor-toolbar", role: "toolbar", "aria-label": t("pj.ed.title") }, undoButton, redoButton), saveStatus),
    tl.el,
    conflictHost,
  );

  /** Without preview files the live view is the recovery block instead of the picture. */
  function syncView(): void {
    el.dataset.spView = spView === "live" && media === null ? "nomedia" : spView;
  }

  paintNoMedia();
  onEdit();

  return {
    el,
    previewSlot,
    audio,
    player,
    edit,
    tl,
    follow: new FollowSwitch(),
    durationMs,
    seek,
    onSeek(listener) {
      seekListeners.add(listener);
      return () => seekListeners.delete(listener);
    },
    playClip,
    stopClip,
    onClip(listener) {
      clipListeners.add(listener);
      listener(clip);
      return () => clipListeners.delete(listener);
    },
    playFromStart,
    setMedia(next) {
      const seen = hasPicture(next);
      if (seen !== pictures) {
        pictures = seen;
        sp.show(shortOpen, jobs);
      }
      // the URL carries the token, which is renewed over time: the copy is the same while its file and preparation time are
      const key = mediaKey(next);
      if (key === mediaId) return;
      mediaId = key;
      const url = mediaOf(next);
      media = url;
      const at = audio.currentTime;
      // the new copy is a new picture: the held short is posed again once it is loaded (after the player has gone back to where it was)
      poseSig = "";
      if (url) {
        loadAudio(url, at);
      } else {
        watch.monitor.idle();
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
      noMedia.hidden = url !== null;
      syncView();
      if (!url) syncHeld();
      refresh();
    },
    onTick(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(next) {
      jobs = next;
      paintNoMedia();
      sp.show(shortOpen, jobs);
    },
    showShort(open) {
      shortOpen = open;
      sp.show(open, jobs);
      syncHeld();
    },
    flush: () => edit.flush(),
    dispose() {
      disposed = true;
      heldRequest = null;
      setClip(null);
      clipListeners.clear();
      seekListeners.clear();
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("pagehide", onLeave);
      unsubscribe();
      listeners.clear();
      sp.dispose();
      player.dispose();
      tl.dispose();
      edit.dispose();
      watch.dispose();
      audio.pause();
      audio.removeAttribute("src");
      setChildren(el);
    },
  };
}

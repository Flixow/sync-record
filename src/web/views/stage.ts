import { keptDuration, toOutput, type Edl, type Range } from "../../shared/edl.js";
import { END_CARD_MS } from "../../shared/effects.js";
import { excerptPieces } from "../../shared/segments.js";
import type { TranscriptWord } from "../../shared/transcript.js";
import type { Aspect } from "../../shared/layout.js";
import type { ProjectFile } from "../../shared/project.js";
import { h, setChildren } from "../lib/dom.js";
import { EditState } from "../lib/edit-state.js";
import { FollowSwitch } from "../lib/follow-scroll.js";
import { historyKey } from "../lib/keys.js";
import type { EdlFile, ProjectApi } from "../lib/project-api.js";
import { attachSkipPlayer, type SkipPlayer } from "../lib/skip-player.js";
import { formatClock } from "../lib/time.js";
import { t } from "../i18n/index.js";
import { buildOverlayModel, NO_PREVIEW_EFFECTS, type ClipOverlayModel, type PreviewEffects } from "./caption-overlay.js";
import { banner } from "./layout.js";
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
  /** Moves the playhead (a position inside a removed range lands after it) and refreshes everything that follows it. Ends a clip preview. */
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
  /** Called at once and on every change with the clip preview that plays now, or null. */
  onClip(listener: (clip: ClipPlayback | null) => void): () => void;
  /** Plays the whole edited program from its start with the picture in the saved shape. Brings the preview into view if it is off screen. */
  playFromStart(): void;
  /** The prepared media came or went (after an export, or prepared again): the player follows without losing the cuts. */
  setMedia(project: ProjectFile): void;
  /** Called with the playhead position on every frame while playing and after every seek or edit. */
  onTick(listener: (ms: number) => void): () => void;
  /** Saves what is pending. */
  flush(): Promise<void>;
  dispose(): void;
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
}

/**
 * The player of the project page: one audio element on the mix, the skip logic over the cut list, the timeline strip,
 * the edit state with its undo/redo and the position readouts. The transcript and the layout preview follow it.
 */
export function stage(api: ProjectApi, project: ProjectFile, saved: EdlFile): Stage {
  const durationMs = project.durationMs;
  const edit = new EditState(api, durationMs, saved);
  // the mix is addressed with the time of its last preparation, so that a prepared-again file is not taken from the cache
  const mediaOf = (current: ProjectFile): string | null => (current.mixProxy ? `${api.mediaUrl(current.mixProxy)}&v=${current.conform.atMs ?? 0}` : null);
  let media = mediaOf(project);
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
      if (elapsed >= END_CARD_MS) return setClip(null);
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

  function refresh(): void {
    let ms = audio.currentTime * 1000;
    // a clip preview jumps to its next segment at the end of one and stops at the end of the last
    while (clip) {
      const segment = clip.segments[clipIndex] as Range;
      if (ms < segment.e) break;
      const next = clip.segments[clipIndex + 1];
      if (!next) {
        if (clip.overlay.effects.endCard) holdEndCard(clip);
        else setClip(null);
        audio.pause();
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
    setClip(null);
    moveTo(ms);
  }

  /** The picture is what the user wants to see when a preview starts: bring it into view once, only when it is off screen. */
  function showPreview(): void {
    (previewSlot.hasChildNodes() ? previewSlot : el).scrollIntoView({ block: "nearest" });
  }

  function playClip(request: ClipRequest, aspect: Aspect): void {
    setClip(null);
    // the pieces left after the episode's cuts, with how many belong to each excerpt: a join with a transition is between excerpts only
    const { pieces: segments, sizes } = excerptPieces(request.segments, edit.edl);
    const first = segments[0];
    if (!first) return;
    moveTo(first.s);
    clipIndex = 0;
    const mine: ClipPlayback = { key: request.key, segments, aspect, overlay: buildOverlayModel(request.words, segments, request.captionStyle, request.hook, request.effects ?? NO_PREVIEW_EFFECTS, sizes) };
    setClip(mine);
    showPreview();
    void audio.play().catch(() => {
      if (clip === mine) setClip(null);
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
    void audio.play().catch(() => undefined);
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
    if (endCardAt === null) setClip(null);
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

  const noMedia = h("p", { class: "hint", "data-testid": "pj-ed-nomedia", hidden: media !== null }, t("pj.ed.noMedia"));
  const previewSlot = h("div");
  const el = h(
    "div",
    { class: "stack", "data-testid": "pj-stage" },
    previewSlot,
    audio,
    noMedia,
    h("div", { class: "row editor-status" }, position, kept, h("div", { class: "row editor-toolbar", role: "toolbar", "aria-label": t("pj.ed.title") }, undoButton, redoButton), saveStatus),
    tl.el,
    conflictHost,
  );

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
      const url = mediaOf(next);
      if (url === media) return;
      media = url;
      const at = audio.currentTime;
      if (url) {
        audio.src = url;
        audio.addEventListener(
          "loadedmetadata",
          () => {
            audio.currentTime = at;
          },
          { once: true },
        );
      } else {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
      noMedia.hidden = url !== null;
      refresh();
    },
    onTick(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    flush: () => edit.flush(),
    dispose() {
      disposed = true;
      setClip(null);
      clipListeners.clear();
      seekListeners.clear();
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("pagehide", onLeave);
      unsubscribe();
      listeners.clear();
      player.dispose();
      tl.dispose();
      edit.dispose();
      audio.pause();
      audio.removeAttribute("src");
      setChildren(el);
    },
  };
}

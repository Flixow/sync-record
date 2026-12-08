import {
  backgroundCss,
  canvasFor,
  CANVASES,
  computeTiles,
  initialsOf,
  tileCss,
  type Aspect,
  type Background,
  type LayoutSource,
  type Tile,
} from "../../shared/layout.js";
import { sceneAt, type Scene } from "../../shared/scenes.js";
import { studioLookId } from "../../shared/studio-scene.js";
import { h } from "../lib/dom.js";
import { t } from "../i18n/index.js";
import type { Stage } from "./stage.js";
import { watchMedia, type MediaState, type MediaWatch } from "../lib/media-watch.js";
import { proxyPosition } from "../lib/proxy-clock.js";

export interface PreviewOptions {
  /** The URL of a video that failed, ready to load again: with the current media token (`ProjectApi.retryMediaUrl`). */
  renewUrl: (url: string) => Promise<string>;
}

/** The long edge of the preview canvas in CSS pixels. */
export const PREVIEW_LONG_EDGE = 640;
/** A playing picture further than this from the audio is moved back (a seek is visible, so smaller drifts are left alone). */
const DRIFT_LIMIT_S = 0.08;
/** A paused picture is moved as soon as it is off the audio by more than this. */
const PAUSED_EPSILON_S = 0.001;
/** How long the test hook waits for a picture before it gives up on it. */
const SHOWN_TIMEOUT_MS = 8000;
/** A presented frame further than this from the seek target is a stale one. */
const STALE_FRAME_S = 0.1;
/** Pictures of the scenes that start within this long are already playing (hidden, in step with the audio), so a cut shows a ready frame. */
const WARM_AHEAD_MS = 2000;

/** A picture the preview can show: its size for the layout and the proxy to play (null when the proxies are removed). */
export interface PreviewSource extends LayoutSource {
  name: string;
  /** URL of the 480p proxy (null when it is removed or not made yet). */
  video: string | null;
  /** Project time (ms) of the proxy's time 0 (`SourceVideo.startMs`); absent: a proxy made before they stopped being padded, which starts at 0. */
  videoStartMs?: number;
  /**
   * Set on the studio look of a camera (id `studioLookId(camera)`, ADR 0001, D18): the camera's proxy underneath and, over it, each studio segment's proxy
   * while its window `s`..`e` (ms on the project timeline, `studioWindow`) lasts. Outside every window the camera shows, never a black or held picture.
   */
  studio?: { segments: { video: string; startMs?: number; s: number; e: number }[] };
  /** Set for a participant without a camera: the name the card shows. The card is drawn here, there is no video. */
  card?: string;
}

export interface PreviewState {
  /** Scenes on the project timeline. */
  scenes: Scene[];
  aspect: Aspect;
  background: Background;
}

export interface LayoutPreview {
  el: HTMLElement;
  /** New scenes, shape or background. */
  update(state: PreviewState): void;
  /** Puts the pictures at the audio's position; called on every frame while playing. */
  tick(ms: number): void;
  /** Test hook: stops, seeks to `ms` and resolves once every visible picture has shown the frame of that instant. */
  seekMs(ms: number): Promise<void>;
  dispose(): void;
}

interface Layers {
  raw: HTMLVideoElement | null;
  segments: { video: HTMLVideoElement; s: number; e: number }[];
}

interface Entry {
  source: PreviewSource;
  /** The tile: a video of the proxy, or a plain box when the proxy is gone; for a studio look, the box that holds the camera and the studio pictures. */
  tile: HTMLElement;
  /** A studio look only. */
  layers: Layers | null;
  /** A second copy of the picture for a blurred background, made when one is first needed. */
  backdrop: HTMLVideoElement | null;
  /** What the tile's pictures report while they load (null: the source has no picture). */
  label: TileLabel | null;
}

declare global {
  interface Window {
    __syncPreview?: { seekMs(ms: number): Promise<void>; canvasSelector: string };
  }
}

const noop = (): void => undefined;

/** The name card of a participant without a camera: the initials in a round avatar and the name under it (the renderer draws the same). */
function makeCard(name: string): HTMLElement {
  return h(
    "div",
    { class: "lay-tile lay-card", "data-testid": "pj-lay-card" },
    h("span", { class: "lay-card-avatar", "aria-hidden": "true" }, initialsOf(name)),
    h("span", { class: "lay-card-name" }, name),
  );
}

/** Project time (ms) of each proxy's time 0, for the proxies that have a start (`SourceVideo.startMs`). */
const proxyStarts = new WeakMap<HTMLVideoElement, number>();

function makeVideo(src: string, testId: string, className: string, startMs?: number): HTMLVideoElement {
  const video = h("video", { class: className, preload: "auto", playsinline: true, tabindex: -1, "aria-hidden": "true", "data-testid": testId, src });
  video.muted = true;
  video.disablePictureInPicture = true;
  if (startMs !== undefined) proxyStarts.set(video, startMs);
  return video;
}

/** One video of a tile, with what the browser reports of its loading. */
interface TrackedVideo {
  video: HTMLVideoElement;
  watch: MediaWatch;
  state: MediaState;
  /** A picture that waits for its turn (a studio segment) is reported only when it failed, not while it has not loaded yet. */
  quiet: boolean;
}

interface TileLabel {
  /** Starts reporting on `video`, which already has its source. */
  track(video: HTMLVideoElement, quiet: boolean): void;
  /** The tile is on the canvas at `css` (its box), or not on it (null): the label is shown over a visible tile only. */
  place(css: Pick<CSSStyleDeclaration, "left" | "top" | "width" | "height"> | null): void;
  dispose(): void;
}

/**
 * The label over a tile whose picture is loading or did not load, so a black tile is never mistaken for a silent camera. A tile of several
 * videos (a studio look) reports the worst of them; its retry loads every failed one again, from a URL with the current media token.
 */
function tileLabel(sourceId: string, renewUrl: (url: string) => Promise<string>, layer: HTMLElement): TileLabel {
  const videos: TrackedVideo[] = [];
  let shown = false;
  const text = h("span", {});
  const retry = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-lay-video-retry", onclick: (event: Event) => {
    // the canvas toggles playback on a click; this one is only for the retry
    event.stopPropagation();
    void retryAll();
  } }, t("pj.lay.video.retry"));
  const el = h("div", { class: "lay-vstate", role: "status", hidden: true, "data-state": "ok", "data-source": sourceId, "data-testid": "pj-lay-video-state" }, text, retry);
  layer.append(el);

  function paint(): void {
    const state: MediaState = videos.some((entry) => entry.state === "failed") ? "failed" : videos.some((entry) => !entry.quiet && entry.state === "loading") ? "loading" : "ok";
    el.dataset.state = state;
    text.textContent = state === "loading" ? t("pj.lay.video.loading") : state === "failed" ? t("pj.lay.video.failed") : "";
    retry.hidden = state !== "failed";
    el.hidden = !shown || state === "ok";
  }

  async function retryAll(): Promise<void> {
    const failed = videos.filter((entry) => entry.state === "failed");
    for (const entry of failed) entry.watch.monitor.start();
    await Promise.all(
      failed.map(async (entry) => {
        const current = entry.video.getAttribute("src");
        if (current) entry.video.src = await renewUrl(current);
      }),
    );
  }

  return {
    track(video, quiet) {
      const entry: TrackedVideo = {
        video,
        quiet,
        state: "ok",
        watch: watchMedia(video, (state) => {
          entry.state = state;
          paint();
        }),
      };
      entry.watch.monitor.start();
      videos.push(entry);
      paint();
    },
    place(css) {
      shown = css !== null;
      if (css) Object.assign(el.style, { left: css.left, top: css.top, width: css.width, height: css.height });
      paint();
    },
    dispose() {
      for (const entry of videos) entry.watch.dispose();
      el.remove();
    },
  };
}

/**
 * The picture of the program as the browser draws it: a container with the canvas's aspect ratio, a background and one
 * <video> per source positioned by the same tiles the renderer uses (`computeTiles`, `tileCss`). The videos play the
 * proxies and follow the audio element; every scene boundary only changes where they sit.
 */
export function layoutPreview(stage: Stage, sources: PreviewSource[], initial: PreviewState, options: PreviewOptions): LayoutPreview {
  const { audio } = stage;
  let state = initial;
  const entries = new Map<string, Entry>();
  const container = h("div", { class: "lay-canvas", "data-testid": "pj-lay-canvas", role: "img", "aria-label": t("pj.lay.preview") });
  const backdropLayer = h("div", { class: "lay-backdrop" });
  container.append(backdropLayer);
  const statesLayer = h("div", { class: "lay-states" });
  container.append(statesLayer);
  for (const source of sources) {
    const label = source.video ? tileLabel(source.id, options.renewUrl, statesLayer) : null;
    const track = (video: HTMLVideoElement, quiet: boolean): HTMLVideoElement => {
      label?.track(video, quiet);
      return video;
    };
    if (source.studio !== undefined) {
      const layers: Layers = {
        raw: source.video ? track(makeVideo(source.video, "pj-lay-look-cam", "lay-look-video", source.videoStartMs), false) : null,
        // a studio picture waits for its window: it is reported only when it cannot be loaded
        segments: source.studio.segments.map((segment) => ({ ...segment, video: track(makeVideo(segment.video, "pj-lay-look-seg", "lay-look-video", segment.startMs), true) })),
      };
      for (const segment of layers.segments) {
        segment.video.hidden = true;
        for (const type of ["loadeddata", "seeked", "canplay"]) segment.video.addEventListener(type, () => updateLooks(audio.currentTime * 1000));
      }
      const box = h("div", { class: "lay-tile lay-look", "data-testid": "pj-lay-look", "data-source": source.id, "data-via": "camera" }, h("div", { class: "lay-look-stage" }, ...[layers.raw, ...layers.segments.map((segment) => segment.video)].filter((video): video is HTMLVideoElement => video !== null)));
      box.hidden = true;
      container.append(box);
      entries.set(source.id, { source, tile: box, backdrop: null, layers, label });
      continue;
    }
    const tile = source.card !== undefined
      ? makeCard(source.card)
      : source.video
      ? track(makeVideo(source.video, "pj-lay-video", "lay-tile", source.videoStartMs), false)
      : h("div", { class: "lay-tile lay-empty", "data-testid": "pj-lay-empty" }, source.name);
    tile.dataset.source = source.id;
    tile.hidden = true;
    container.append(tile);
    entries.set(source.id, { source, tile, backdrop: null, layers: null, label });
  }

  let appliedScene: Scene | null = null;
  /** Index of `appliedScene` in the scene list (-1 for none). */
  let appliedIndex = -1;
  let dirty = true;
  let visible = new Set<HTMLVideoElement>();
  /** Pictures that are not on screen but play in step with the audio because the next scene needs them. */
  let warm = new Set<HTMLVideoElement>();
  let disposed = false;

  function layoutSize(): void {
    const canvas = canvasFor(state.aspect, PREVIEW_LONG_EDGE);
    // the canvas is as wide as its long edge allows, and a tall one (9:16) never grows past the height cap, keeping its shape
    container.style.width = `min(${canvas.width}px, calc(var(--lay-max-height, ${PREVIEW_LONG_EDGE}px) * ${canvas.width} / ${canvas.height}))`;
    container.style.aspectRatio = `${canvas.width} / ${canvas.height}`;
    container.dataset.aspect = state.aspect;
  }

  /** Blur and its bleed scale with the rendered size of the container, which is smaller than the canvas on a narrow page. */
  function styleBackground(): void {
    const canvas = CANVASES[state.aspect];
    const css = backgroundCss(state.background, canvas);
    container.style.backgroundColor = css.backgroundColor;
    const scale = container.clientWidth > 0 ? container.clientWidth / canvas.width : 1;
    const blur = css.blurPx * scale;
    container.style.setProperty("--lay-blur", `${blur.toFixed(2)}px`);
    // the blurred copy is drawn larger than the container, so the blur does not fade into transparent edges
    container.style.setProperty("--lay-bleed", `${(blur * 2).toFixed(2)}px`);
  }

  /** What a scene draws for source `id`: the studio look of a camera when the scene asks for it and the camera has one, else the source itself. */
  const entryFor = (scene: Scene, id: string): Entry | undefined => (scene.look === "studio" ? entries.get(studioLookId(id)) : undefined) ?? entries.get(id);
  const videosOf = (entry: Entry): HTMLVideoElement[] => (entry.layers ? [...(entry.layers.raw ? [entry.layers.raw] : []), ...entry.layers.segments.map((segment) => segment.video)] : entry.tile instanceof HTMLVideoElement ? [entry.tile] : []);

  const backdropOf = (entry: Entry): HTMLVideoElement | null => {
    // a studio picture is a finished scene of its own: the blurred background of a studio look stays the plain colour, as a name card's does
    if (!entry.source.video || entry.layers) return null;
    if (!entry.backdrop) {
      entry.backdrop = makeVideo(entry.source.video, "pj-lay-bg-video", "lay-bg-video", entry.source.videoStartMs);
      entry.backdrop.hidden = true;
      backdropLayer.append(entry.backdrop);
    }
    return entry.backdrop;
  };

  function syncOne(video: HTMLVideoElement, ms: number, hard: boolean): void {
    const playing = !audio.paused && !audio.ended;
    // the proxy starts at its recording's start, not at project time 0: before that, and after it ends, there is nothing to show
    const position = proxyPosition(ms, proxyStarts.get(video), video.duration);
    video.style.visibility = position.show ? "" : "hidden";
    if (!position.show) {
      if (!video.paused) video.pause();
      // before its start the proxy waits on its first frame, ready for the moment the recording begins
      if (ms < (proxyStarts.get(video) ?? 0) && !video.seeking && video.currentTime > PAUSED_EPSILON_S) video.currentTime = 0;
      return;
    }
    const target = position.at;
    const drift = Math.abs(video.currentTime - target);
    if (hard || (!video.seeking && drift > (playing ? DRIFT_LIMIT_S : PAUSED_EPSILON_S))) video.currentTime = target;
    if (playing) {
      if (video.paused) void video.play().catch(noop);
    } else if (!video.paused) {
      video.pause();
    }
  }

  /** Puts the tiles of `scene` on the canvas; returns the videos that are on screen now. */
  function place(scene: Scene | null): Set<HTMLVideoElement> {
    layoutSize();
    styleBackground();
    const shown = new Set<HTMLVideoElement>();
    const canvas = CANVASES[state.aspect];
    const layoutSources = scene ? scene.sources.map((id) => entryFor(scene, id)?.source).filter((source): source is PreviewSource => source !== undefined) : [];
    const { tiles } = scene && layoutSources.length > 0
      ? computeTiles({ layout: scene.layout, canvas, sources: layoutSources, ...(scene.fit ? { fit: scene.fit } : {}), background: state.background })
      : { tiles: [] as Tile[] };
    const placed = new Set<string>();
    tiles.forEach((tile, index) => {
      const entry = entries.get(tile.sourceId);
      if (!entry) return;
      placed.add(tile.sourceId);
      const css = tileCss(tile, canvas);
      Object.assign(entry.tile.style, css);
      // a studio look is a 16:9 picture (the camera is cropped to its shape first, as in the render) that the tile crops: the stage is that picture, sized and moved so the tile shows the crop
      if (entry.layers) {
        const stageBox = entry.tile.firstElementChild as HTMLElement;
        const pct = (value: number): string => `${(100 * value).toFixed(4)}%`;
        Object.assign(stageBox.style, { width: pct(tile.sourceSize.w / tile.crop.w), height: pct(tile.sourceSize.h / tile.crop.h), left: pct(-tile.crop.x / tile.crop.w), top: pct(-tile.crop.y / tile.crop.h) });
      }
      entry.tile.style.zIndex = String(index + 1);
      entry.tile.hidden = false;
      entry.label?.place(css);
      for (const video of videosOf(entry)) shown.add(video);
    });
    for (const [id, entry] of entries) {
      if (placed.has(id)) continue;
      entry.tile.hidden = true;
      entry.label?.place(null);
      for (const video of videosOf(entry)) if (!video.paused) video.pause();
    }
    // a blurred background is the featured picture, as the renderer draws it
    const featured = state.background.kind === "blur" ? tiles[0]?.sourceId : undefined;
    for (const [id, entry] of entries) {
      const backdrop = id === featured ? backdropOf(entry) : entry.backdrop;
      if (!backdrop) continue;
      backdrop.hidden = id !== featured;
      if (id === featured) shown.add(backdrop);
      else if (!backdrop.paused) backdrop.pause();
    }
    container.dataset.layout = scene ? scene.layout : "";
    container.dataset.look = scene?.look ?? "";
    container.dataset.sceneStart = scene ? String(scene.s) : "";
    container.dataset.tiles = String(tiles.length);
    return shown;
  }

  /**
   * A picture that was hidden is paused wherever it was, and a seek in a proxy takes a while (up to a second): at a cut
   * the new tile would show a stale frame or nothing. So the pictures of every scene that starts within the next
   * WARM_AHEAD_MS are already playing, in step with the audio, when the cut comes.
   */
  function warmUp(ms: number): void {
    const wanted = new Set<HTMLVideoElement>();
    if (!audio.paused && !audio.ended) {
      for (let index = appliedIndex + 1; index < state.scenes.length; index++) {
        const next = state.scenes[index] as Scene;
        if (next.s > ms + WARM_AHEAD_MS) break;
        next.sources.forEach((id, order) => {
          const entry = entryFor(next, id);
          if (!entry) return;
          for (const video of videosOf(entry)) if (!visible.has(video)) wanted.add(video);
          // the featured picture of a blurred background is a second copy of that source
          const backdrop = order === 0 && state.background.kind === "blur" ? backdropOf(entry) : null;
          if (backdrop && !visible.has(backdrop)) wanted.add(backdrop);
        });
      }
    }
    for (const video of warm) if (!wanted.has(video) && !visible.has(video) && !video.paused) video.pause();
    warm = wanted;
    for (const video of warm) syncOne(video, ms, false);
  }

  /**
   * The studio look of each placed camera at `ms`: the studio picture of the segment whose window holds the instant (the later one where two
   * do), else the camera. A studio picture that has not shown a frame yet (still seeking) is kept hidden, so the camera stands in for it and
   * no black or stale frame appears; `data-via` says which one is on screen.
   */
  function updateLooks(ms: number): void {
    for (const entry of entries.values()) {
      const layers = entry.layers;
      if (!layers || entry.tile.hidden) continue;
      let top = -1;
      layers.segments.forEach((segment, index) => {
        if (ms >= segment.s && ms <= segment.e) top = index;
      });
      const ready = top >= 0 && (layers.segments[top] as Layers["segments"][number]).video.readyState >= 2 && !(layers.segments[top] as Layers["segments"][number]).video.seeking && (layers.segments[top] as Layers["segments"][number]).video.style.visibility !== "hidden";
      layers.segments.forEach((segment, index) => {
        segment.video.hidden = !(ready && index === top);
      });
      entry.tile.dataset.via = ready ? "studio" : "camera";
    }
  }

  function tick(ms: number, hard = false): void {
    if (disposed) return;
    const scene = sceneAt(state.scenes, ms);
    if (dirty || scene !== appliedScene) {
      const before = visible;
      visible = place(scene);
      appliedScene = scene;
      appliedIndex = scene ? state.scenes.indexOf(scene) : -1;
      dirty = false;
      // a picture that was warming up is already at the right frame: no visible seek at the cut
      for (const video of visible) syncOne(video, ms, hard || (!before.has(video) && !warm.has(video)));
    } else {
      for (const video of visible) syncOne(video, ms, hard);
    }
    warmUp(ms);
    updateLooks(ms);
  }

  const onAudio = (): void => tick(audio.currentTime * 1000);
  for (const type of ["play", "pause", "seeked", "ratechange"]) audio.addEventListener(type, onAudio);
  const resize = new ResizeObserver(() => {
    styleBackground();
  });
  resize.observe(container);
  container.addEventListener("click", () => {
    if (audio.paused) void audio.play().catch(noop);
    else audio.pause();
  });

  /** Resolves when `video` shows the frame of its current position (a seek, then a presented frame). */
  function shown(video: HTMLVideoElement): Promise<void> {
    return new Promise((resolve) => {
      const give = setTimeout(resolve, SHOWN_TIMEOUT_MS);
      const finish = (): void => {
        clearTimeout(give);
        // one more frame: the compositor has drawn the picture before the caller reads the page
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      };
      const presented = (): void => {
        // a seek to the frame already on screen presents nothing new, so the callback is not waited for forever
        const fallback = setTimeout(finish, 300);
        // a frame presented from before the seek (still in the compositor) is not the answer: ask for the next one
        const wait = (): void => {
          video.requestVideoFrameCallback((_now, metadata) => {
            if (Math.abs(metadata.mediaTime - video.currentTime) > STALE_FRAME_S && video.readyState >= 2) {
              wait();
              return;
            }
            clearTimeout(fallback);
            finish();
          });
        };
        wait();
      };
      if (!video.seeking && video.readyState >= 2) presented();
      else video.addEventListener("seeked", presented, { once: true });
    });
  }

  layoutSize();
  styleBackground();
  tick(audio.currentTime * 1000);

  return {
    el: container,
    update(next) {
      state = next;
      dirty = true;
      tick(audio.currentTime * 1000);
    },
    tick: (ms) => tick(ms),
    async seekMs(ms) {
      audio.pause();
      stage.player.seek(ms);
      const landed = Math.abs(audio.currentTime * 1000 - ms) < 2 ? ms : audio.currentTime * 1000;
      tick(landed, true);
      // a picture that shows nothing at this instant (before its recording starts, or after it ended) has no frame to wait for
      await Promise.all([...visible].filter((video) => video.style.visibility !== "hidden").map((video) => shown(video)));
      // a studio picture that was still seeking took the camera's place until now
      updateLooks(landed);
    },
    dispose() {
      disposed = true;
      for (const type of ["play", "pause", "seeked", "ratechange"]) audio.removeEventListener(type, onAudio);
      resize.disconnect();
      for (const entry of entries.values()) {
        entry.label?.dispose();
        for (const video of [...videosOf(entry), entry.backdrop]) {
          if (video instanceof HTMLVideoElement) {
            video.pause();
            video.removeAttribute("src");
            video.load();
          }
        }
      }
      container.replaceChildren();
    },
  };
}

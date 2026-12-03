import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Range } from "../../shared/edl.js";
import { backgroundFfmpeg, CARD_SIZE, computeTiles, DEFAULT_BACKGROUND, initialsOf, tileFfmpeg, type Background, type LayoutSource, type Tile } from "../../shared/layout.js";
import type { Canvas } from "../../shared/safe-area.js";
import { frameMs } from "../../shared/project.js";
import { studioLookId, studioWindow, STUDIO_PICTURE, type StudioSegment } from "../../shared/studio-scene.js";
import type { ProjectSource } from "../../shared/project.js";
import type { Scene } from "../../shared/scenes.js";
import { videoTimelineFilter } from "./conform.js";
import { sourceSeek, type SeekWindow } from "./render-windows.js";

/** A name card the scenes may show: the source id and the name of the participant who has no camera. */
export interface CardInput {
  id: string;
  name: string;
}

export interface LayoutVideoInput {
  /**
   * Video sources with the ffmpeg input index of their original recording. With `windows` a source has one input per window
   * (`window` is its index), each opened with `-ss` at the start of its window; a source without `window` is read from the start.
   */
  inputs: { source: ProjectSource; input: number; window?: number }[];
  /** The windows the seeked inputs belong to: pieces `kept[first .. first + count)` are cut from the input of their window, at `range - originMs`. */
  windows?: SeekWindow[];
  /**
   * The studio recordings, with the ffmpeg input index of each (ADR 0001, D18). A scene whose `look` is "studio" shows a camera that has some of them
   * as the camera with its studio segments laid over it: the studio picture where it exists, the raw camera everywhere else. Absent: every scene
   * shows the raw cameras.
   */
  studio?: { source: StudioSegment; input: number }[];
  /** Name cards of the participants without a camera: generated at the size of their tile, no input. */
  cards?: CardInput[];
  canvas: Canvas;
  fps: number;
  /** Scenes on the OUTPUT timeline (after the cuts), ms, tiling [0, programMs]. */
  scenes: Scene[];
  /** Kept ranges of the project timeline, already on the frame grid. */
  kept: Range[];
  totalMs: number;
  background: Background;
  /** Compose on the whole canvas, ignoring the safe area of vertical video (a thumbnail). */
  fullBleed?: boolean;
}

const sec = (frames: number, fps: number): string => (frames / fps).toFixed(6);


/** The bundled fonts (captions, thumbnails, name cards); `assets/` sits next to `src/` and `dist/` in a checkout and in the image. */
export const FONTS_DIR = fileURLToPath(new URL("../../../assets/fonts", import.meta.url));

/** A value of a filter option, quoted for a filter graph (the quote, the colon and the backslash escaped). */
export const escapePath = (value: string): string => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "'\\''").replace(/:/g, "\\:")}'`;

const CARD_BACKGROUND = "0x1c2433";
const CARD_AVATAR = "0x4f7df3";
const CARD_FONT = "NotoSans-Bold.ttf";

/** A name safe to put inside a quoted drawtext value: letters, digits and a few separators, never a quote, colon, comma or backslash. */
export const plainText = (name: string): string => name.replace(/[^\p{L}\p{N} ._()-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/**
 * The filter chain of a name card: a flat panel with a round avatar (the initials) and the name under it, as `w`x`h`
 * pixels for `frames` frames. The avatar is built from one frame and repeated, so the equation runs once.
 * Returns the lines of a graph that ends in `[label]`.
 */
export function cardGraph(label: string, name: string, w: number, h: number, frames: number, fps: number): string[] {
  const short = Math.min(w, h);
  const avatar = Math.max(2, Math.floor((short * 0.34) / 2) * 2);
  const shift = Math.round(short * 0.06);
  const initials = plainText(initialsOf(name)) || "?";
  const shown = plainText(name);
  const font = escapePath(path.join(FONTS_DIR, CARD_FONT));
  const radius = avatar / 2;
  const lines = [
    `color=c=${CARD_BACKGROUND}:s=${w}x${h}:r=${fps}:d=${sec(frames, fps)},format=yuv420p[${label}_bg]`,
    `color=c=${CARD_AVATAR}:s=${avatar}x${avatar}:r=${fps}:d=${sec(1, fps)},format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='if(lte(hypot(X-${radius - 0.5},Y-${radius - 0.5}),${radius}),255,0)',loop=loop=-1:size=1:start=0[${label}_av]`,
  ];
  const text = (value: string, size: number, y: string): string => `drawtext=fontfile=${font}:text='${value}':expansion=none:fontsize=${size}:fontcolor=white:x=(w-text_w)/2:y=${y}`;
  const chain = [
    `[${label}_bg][${label}_av]overlay=x=(W-w)/2:y=(H-h)/2-${shift}:shortest=1`,
    text(initials, Math.round(avatar * 0.42), `(h-text_h)/2-${shift}`),
    ...(shown === "" ? [] : [text(shown, Math.max(12, Math.round(short * 0.06)), `(h+${avatar})/2-${shift}+${Math.round(short * 0.05)}`)]),
    "setsar=1",
  ];
  lines.push(`${chain.join(",")}[${label}]`);
  return lines;
}

/**
 * The picture of the program: every source conformed to the timeline and cut to the kept ranges once, then split into
 * the scenes, each composed with the shared layout engine (the same tiles the browser preview draws), and joined.
 * Scene edges lie on frames, so the video is exactly `sum of kept frames` long.
 */
export function layoutVideoGraph(input: LayoutVideoInput): { graph: string; label: string } {
  const { fps, canvas } = input;
  const frame = frameMs(fps);
  const lines: string[] = [];
  const byId = new Map(input.inputs.filter((item) => item.window === undefined).map((item) => [item.source.id, item]));
  /** The sources that are read in windows: one input per window. */
  const windowed = new Map<string, { source: ProjectSource; input: number; window: number }[]>();
  for (const item of input.inputs) if (item.window !== undefined) windowed.set(item.source.id, [...(windowed.get(item.source.id) ?? []), { source: item.source, input: item.input, window: item.window }]);
  const known = (id: string): { source: ProjectSource } | undefined => byId.get(id) ?? windowed.get(id)?.[0];
  const cardNames = new Map((input.cards ?? []).map((card) => [card.id, card.name]));
  const studioOf = (cameraId: string): { source: StudioSegment; input: number }[] => (input.studio ?? []).filter((item) => item.source.studio.cameraId === cameraId);
  /** The id a scene's source is drawn as: the studio look of a camera when the scene asks for it and the camera has a studio recording. */
  const drawnAs = (scene: Scene, id: string): string => (scene.look === "studio" && byId.get(id)?.source.kind === "camera" && studioOf(id).length > 0 ? studioLookId(id) : id);

  const tagOf = (id: string): string => id.replace(/[^A-Za-z0-9]/g, "_");
  const studioRawId = (id: string): string => (id.endsWith("#studio") ? id.slice(0, -"#studio".length) : id);
  /**
   * The studio look of a camera on the whole project timeline: the raw camera, cropped to the studio picture's shape, with each studio
   * segment laid over it exactly while its window (`studioWindow`) lasts. Outside the windows the camera shows, so there is never a black frame,
   * a held frame or a jump; both are conformed with the same retiming as every other source, so they stay on the camera's clock.
   */
  function studioLookGraph(from: string, camera: { source: ProjectSource; input: number }, segments: { source: StudioSegment; input: number }[], tag: string): string[] {
    const picture = `${STUDIO_PICTURE.width}:${STUDIO_PICTURE.height}`;
    const out: string[] = [];
    out.push(`[${from}]${videoTimelineFilter(camera.source, fps, [`scale=${picture}:force_original_aspect_ratio=increase:flags=bilinear`, `crop=${picture}`], true)},tpad=stop_mode=add:stop_duration=${(input.totalMs / 1000).toFixed(6)}:color=black[look_${tag}_0]`);
    const eps = 0.25 / fps;
    let current = `look_${tag}_0`;
    segments.forEach((item, index) => {
      const window = studioWindow(item.source, fps);
      if (!window) return;
      out.push(`[${item.input}:v]${videoTimelineFilter(item.source, fps, [`scale=${picture}:flags=bilinear`], true)}[seg_${tag}_${index}]`);
      const next = `look_${tag}_${index + 1}`;
      out.push(`[${current}][seg_${tag}_${index}]overlay=eof_action=pass:repeatlast=0:enable='between(t,${(window.s / 1000 - eps).toFixed(6)},${(window.e / 1000 + eps).toFixed(6)})',setsar=1,format=yuv420p[${next}]`);
      current = next;
    });
    out.push(`[${current}]null[full_${tag}]`);
    return out;
  }

  // 1. scene boundaries in frames, and which tiles each scene draws
  const bounds: number[] = [0];
  for (const scene of input.scenes) bounds.push(Math.round(scene.e / frame));
  const programFrames = input.kept.reduce((sum, range) => sum + Math.round((range.e - range.s) / frame), 0);
  bounds[bounds.length - 1] = programFrames;
  const composed = input.scenes.map((scene, index) => {
    const sources: LayoutSource[] = scene.sources.flatMap((id): LayoutSource[] => {
      if (cardNames.has(id)) return [{ id, kind: "card", width: CARD_SIZE.width, height: CARD_SIZE.height }];
      const source = known(id)?.source;
      if (!source || source.width === null || source.height === null) return [];
      const drawn = drawnAs(scene, id);
      if (drawn !== id) return [{ id: drawn, kind: "camera", width: STUDIO_PICTURE.width, height: STUDIO_PICTURE.height }];
      return [{ id: source.id, kind: source.kind === "screen" ? "screen" : "camera", width: source.width, height: source.height }];
    });
    const placed = computeTiles({ layout: scene.layout, canvas, sources, ...(scene.fit ? { fit: scene.fit } : {}), background: input.background, ...(input.fullBleed ? { fullBleed: true } : {}) });
    const { tiles } = placed;
    // a blurred background is a blurred picture of the featured source: a card has none and a studio look is not blurred, so the plain background stays (as in the preview)
    const featured = tiles[0]?.sourceId ?? "";
    const background = placed.background.kind === "blur" && (cardNames.has(featured) || studioRawId(featured) !== featured) ? DEFAULT_BACKGROUND : placed.background;
    return { index, a: bounds[index] as number, b: bounds[index + 1] as number, tiles, background };
  }).filter((scene) => scene.b > scene.a);
  if (composed.length === 0) throw new Error("no scenes to render");

  // 2. every used source: conform, cut, then one branch per use (tiles and blurred backgrounds)
  const uses = new Map<string, number>();
  for (const scene of composed) {
    for (const tile of scene.tiles) if (!cardNames.has(tile.sourceId)) uses.set(tile.sourceId, (uses.get(tile.sourceId) ?? 0) + 1);
    if (scene.background.kind === "blur" && scene.tiles[0]) uses.set(scene.tiles[0].sourceId, (uses.get(scene.tiles[0].sourceId) ?? 0) + 1);
  }
  const branch = new Map<string, string[]>();
  // an input can be read once: a camera drawn both plain and as its studio look is split first
  const demand = new Map<string, number>();
  for (const id of uses.keys()) {
    const raw = studioRawId(id);
    demand.set(raw, (demand.get(raw) ?? 0) + 1);
  }
  const rawLabels = new Map<string, string[]>();
  for (const [raw, count] of demand) {
    const item = byId.get(raw);
    if (!item) continue;
    const tag = tagOf(raw);
    if (count === 1) {
      rawLabels.set(raw, [`${item.input}:v`]);
    } else {
      const names = Array.from({ length: count }, (_, i) => `raw_${tag}_${i}`);
      lines.push(`[${item.input}:v]split=${count}${names.map((name) => `[${name}]`).join("")}`);
      rawLabels.set(raw, names);
    }
  }
  /** How long the black after a source's last frame lasts: the window's length with a little slack (a full read: the whole project). */
  const padSec = (win: SeekWindow): string => (win.originMs > 0 ? (win.endMs - win.originMs) / 1000 + 2 : input.totalMs / 1000).toFixed(6);
  /** One use of a cut source is one branch of its program picture: the picture is split when a source is drawn more than once. */
  const splitCut = (tag: string, count: number): string[] => {
    const names = Array.from({ length: count }, (_, i) => `u_${tag}_${i}`);
    lines.push(`[cut_${tag}]split=${count}${names.map((name) => `[${name}]`).join("")}`);
    return names;
  };
  /**
   * The cut of a source that is read in windows: each window's input (opened at the window start) is conformed on the window's own
   * timeline, its pieces are cut out at `range - originMs`, and the pieces of all windows are joined in playing order.
   */
  const windowedCut = (tag: string, openings: { source: ProjectSource; input: number; window: number }[]): string[] => {
    const out: string[] = [];
    const cut = (label: string, win: SeekWindow, range: Range): string => `trim=start_frame=${Math.round((range.s - win.originMs) / frame)}:end_frame=${Math.round((range.e - win.originMs) / frame)},setpts=PTS-STARTPTS[${label}]`;
    const wins = input.windows as SeekWindow[];
    if (input.kept.length === 1) {
      const item = openings[0] as { source: ProjectSource; input: number; window: number };
      const win = wins[item.window] as SeekWindow;
      out.push(`[${item.input}:v]${videoTimelineFilter(item.source, fps, [], false, sourceSeek(item.source, win.originMs))},tpad=stop_mode=add:stop_duration=${padSec(win)}:color=black[full_${tag}]`);
      out.push(`[full_${tag}]${cut(`cut_${tag}`, win, input.kept[0] as Range)}`);
      return out;
    }
    const pieces: string[] = [];
    for (const item of [...openings].sort((a, b) => a.window - b.window)) {
      const win = wins[item.window] as SeekWindow;
      const full = `full_${tag}_w${item.window}`;
      out.push(`[${item.input}:v]${videoTimelineFilter(item.source, fps, [], false, sourceSeek(item.source, win.originMs))},tpad=stop_mode=add:stop_duration=${padSec(win)}:color=black[${full}]`);
      const mine = Array.from({ length: win.count }, (_, k) => win.first + k);
      if (mine.length > 1) out.push(`[${full}]split=${mine.length}${mine.map((i) => `[p_${tag}_${i}]`).join("")}`);
      for (const i of mine) {
        out.push(`[${mine.length > 1 ? `p_${tag}_${i}` : full}]${cut(`q_${tag}_${i}`, win, input.kept[i] as Range)}`);
        pieces.push(`[q_${tag}_${i}]`);
      }
    }
    out.push(`${pieces.join("")}concat=n=${input.kept.length}:v=1:a=0,setpts=N/(${fps}*TB)[cut_${tag}]`);
    return out;
  };
  for (const [id, count] of uses) {
    const raw = studioRawId(id);
    const seeked = windowed.get(raw);
    if (seeked) {
      if (id !== raw) throw new Error(`source ${raw} is read in windows and cannot be drawn as a studio look`);
      lines.push(...windowedCut(tagOf(id), seeked));
      branch.set(id, count === 1 ? [`cut_${tagOf(id)}`] : splitCut(tagOf(id), count));
      continue;
    }
    const item = byId.get(raw);
    if (!item) continue;
    const tag = tagOf(id);
    const from = rawLabels.get(raw)?.shift();
    if (!from) throw new Error(`source ${raw} has no free input`);
    if (id === raw) {
      lines.push(`[${from}]${videoTimelineFilter(item.source, fps, [])},tpad=stop_mode=add:stop_duration=${(input.totalMs / 1000).toFixed(6)}:color=black[full_${tag}]`);
    } else {
      lines.push(...studioLookGraph(from, item, studioOf(raw), tag));
    }
    const pieces: string[] = [];
    if (input.kept.length === 1) {
      const range = input.kept[0] as Range;
      lines.push(`[full_${tag}]trim=start_frame=${Math.round(range.s / frame)}:end_frame=${Math.round(range.e / frame)},setpts=PTS-STARTPTS[cut_${tag}]`);
    } else {
      lines.push(`[full_${tag}]split=${input.kept.length}${input.kept.map((_, i) => `[p_${tag}_${i}]`).join("")}`);
      input.kept.forEach((range, i) => {
        lines.push(`[p_${tag}_${i}]trim=start_frame=${Math.round(range.s / frame)}:end_frame=${Math.round(range.e / frame)},setpts=PTS-STARTPTS[q_${tag}_${i}]`);
        pieces.push(`[q_${tag}_${i}]`);
      });
      lines.push(`${pieces.join("")}concat=n=${input.kept.length}:v=1:a=0,setpts=N/(${fps}*TB)[cut_${tag}]`);
    }
    branch.set(id, count === 1 ? [`cut_${tag}`] : splitCut(tag, count));
  }
  const take = (id: string): string => {
    const list = branch.get(id);
    const name = list?.shift();
    if (!name) throw new Error(`source ${id} has no free branch`);
    return name;
  };

  // 3. scenes
  const labels: string[] = [];
  for (const scene of composed) {
    const n = scene.b - scene.a;
    const tag = `s${scene.index}`;
    let base: string;
    if (scene.background.kind === "blur") {
      const feature = scene.tiles[0] as Tile;
      const bg = backgroundFfmpeg(scene.background, canvas, "x", fps);
      lines.push(`[${take(feature.sourceId)}]trim=start_frame=${scene.a}:end_frame=${scene.b},setpts=PTS-STARTPTS,${bg.chain},format=yuv420p[${tag}_bg]`);
      base = `${tag}_bg`;
    } else {
      const bg = backgroundFfmpeg(scene.background, canvas, "x", fps);
      lines.push(`${bg.chain}:d=${sec(n, fps)},setsar=1,format=yuv420p[${tag}_bg]`);
      base = `${tag}_bg`;
    }
    let current = base;
    [...scene.tiles].sort((x, y) => x.z - y.z).forEach((tile, k) => {
      const f = tileFfmpeg(tile);
      const chain = [`trim=start_frame=${scene.a}:end_frame=${scene.b}`, "setpts=PTS-STARTPTS", f.crop, f.scale, f.pad, "setsar=1"].filter((part) => part !== "");
      if (cardNames.has(tile.sourceId)) lines.push(...cardGraph(`${tag}_t${k}`, cardNames.get(tile.sourceId) as string, tile.w, tile.h, n, fps));
      else lines.push(`[${take(tile.sourceId)}]${chain.join(",")}[${tag}_t${k}]`);
      const out = `${tag}_o${k}`;
      lines.push(`[${current}][${tag}_t${k}]overlay=${f.overlay.x}:${f.overlay.y}:eof_action=pass:repeatlast=0,format=yuv420p[${out}]`);
      current = out;
    });
    labels.push(`[${current}]`);
  }
  lines.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0,setpts=N/(${fps}*TB)[vout]`);
  return { graph: lines.join(";\n"), label: "[vout]" };
}

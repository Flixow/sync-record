// The live caption overlay and the hook card of the in-browser short preview. The events come from the same functions that
// burn the captions in (`layoutCaptions`, `captionPlacements` over `wordsOnSegments`), so the preview shows the words, the
// line breaks and the places of the render; only the pixels (the browser's font, no libass) differ. The chosen effects are drawn as
// the browser can (docs/shorts.md, "Preview and render"): the progress bar and the push-in follow the short's own timeline, a
// transition is a dip or a moving seam at the joins between excerpts (never at a cut inside one), the end card holds the picture.

import { captionPlacements, captionStyleById, hookCardLayout, layoutCaptions, POP_SCALE, type CaptionLine, type CaptionPlacement, type CaptionStyle } from "../../shared/captions.js";
import type { Range } from "../../shared/edl.js";
import { END_CARD_MS, HOOK_CARD_MS, PROGRESS_BAR_PX, PUSH_IN_END, TRANSITION_MS, type CaptionPosition, type EndCard, type JoinTransition } from "../../shared/effects.js";
import { wordsOnSegments } from "../../shared/segments.js";
import type { Canvas } from "../../shared/safe-area.js";
import type { TranscriptWord } from "../../shared/transcript.js";
import { h, setChildren } from "../lib/dom.js";

/** The canvas of a short: what the vertical presets render. */
export const SHORT_CANVAS: Canvas = { width: 1080, height: 1920 };

/** The effects the preview draws; each one is absent when it is not chosen. */
export interface PreviewEffects {
  transitions: JoinTransition;
  pushIn: boolean;
  progressBar: boolean;
  endCard: EndCard | null;
  /** How long the hook card stays, ms (2000, 3000 or 4000). */
  hookMs: number;
  /** Where the captions sit; null: where the caption style puts them. */
  captionPosition: CaptionPosition | null;
  /** The highlight colour (#RRGGBB) of the spoken caption word and of the progress bar; null: the style's own (white bar). */
  accent: string | null;
}

export const NO_PREVIEW_EFFECTS: PreviewEffects = { transitions: "cut", pushIn: false, progressBar: false, endCard: null, hookMs: HOOK_CARD_MS, captionPosition: null, accent: null };

/** What the preview of one short shows over the picture. */
export interface ClipOverlayModel {
  canvas: Canvas;
  style: CaptionStyle | null;
  /** Caption events on the timeline of the short. */
  events: CaptionLine[];
  placements: CaptionPlacement[];
  hook: string | null;
  effects: PreviewEffects;
  /** Pieces per excerpt (`excerptPieces`): the joins with a transition are between excerpts, the push-in runs across a cut inside one. */
  sizes: number[];
  /** Set by the stage while the end card holds the picture after the last excerpt: ms since it appeared; null otherwise. */
  endElapsedMs: number | null;
}

/**
 * The caption style the render burns in: the preset with the short's own choices laid over it. `captions.position` moves the block to the top, the
 * middle or the bottom of the safe area; `captions.highlight` (the accent) is the colour of the spoken word. Absent: as the preset says.
 */
export function captionStyleFor(styleId: string, effects: Pick<PreviewEffects, "captionPosition" | "accent">): CaptionStyle | null {
  const preset = captionStyleById(styleId);
  if (!preset) return null;
  return { ...preset, position: effects.captionPosition ?? preset.position, highlight: effects.accent ?? preset.highlight };
}

/** The overlay of a short made of `segments` (project timeline, in playing order): captions of `style` (null: none) and the hook card. */
export function buildOverlayModel(words: TranscriptWord[], segments: Range[], styleId: string | null, hook: string | null, effects: PreviewEffects = NO_PREVIEW_EFFECTS, sizes: number[] = segments.map(() => 1), canvas: Canvas = SHORT_CANVAS): ClipOverlayModel {
  const style = styleId === null ? null : captionStyleFor(styleId, effects);
  const events = style ? layoutCaptions(wordsOnSegments(words, segments), canvas, style) : [];
  return { canvas, style, events, placements: style ? captionPlacements(events, canvas, style) : [], hook: hook && hook.trim() !== "" ? hook.trim() : null, effects, sizes, endElapsedMs: null };
}

/** Where each excerpt of the short starts and how long it is, on the timeline of the short (ms); and the length of the whole. */
export function excerptSpans(segments: Range[], sizes: number[]): { starts: number[]; lengths: number[]; total: number } {
  const starts: number[] = [];
  const lengths: number[] = [];
  let at = 0;
  let piece = 0;
  for (const size of sizes) {
    let length = 0;
    for (let i = 0; i < size; i++) length += (segments[piece + i]?.e ?? 0) - (segments[piece + i]?.s ?? 0);
    piece += size;
    starts.push(at);
    lengths.push(length);
    at += length;
  }
  return { starts, lengths, total: at };
}

/** The scale of the picture at `at` ms of the short: 1.00 growing to PUSH_IN_END over each excerpt, as the render's push-in (a cut inside an excerpt does not restart it). */
export function pushInScale(spans: ReturnType<typeof excerptSpans>, at: number): number {
  let g = spans.starts.length - 1;
  while (g > 0 && at < (spans.starts[g] as number)) g -= 1;
  const length = spans.lengths[g] ?? 0;
  return length > 0 ? 1 + (PUSH_IN_END - 1) * Math.min(1, Math.max(0, (at - (spans.starts[g] as number)) / length)) : 1;
}

/** How far a join's transition has run at `at` ms of the short, 0..1 over the nominal length centred on the join; null outside every join. Only between excerpts. */
export function transitionProgress(spans: ReturnType<typeof excerptSpans>, kind: JoinTransition, at: number): number | null {
  if (kind === "cut") return null;
  const half = TRANSITION_MS[kind] / 2;
  for (let g = 1; g < spans.starts.length; g++) {
    const join = spans.starts[g] as number;
    if (at >= join - half && at < join + half) return (at - (join - half)) / (2 * half);
  }
  return null;
}

/** Where the project time `ms` falls: the segment and the time on the short. `from` is the segment to try first (a segment may repeat a stretch of an earlier one). */
export function locate(segments: Range[], ms: number, from = 0): { index: number; at: number } | null {
  const starts: number[] = [];
  let offset = 0;
  for (const segment of segments) {
    starts.push(offset);
    offset += segment.e - segment.s;
  }
  const order = [...segments.keys()].sort((a, b) => (a < from ? 1 : 0) - (b < from ? 1 : 0) || a - b);
  for (const index of order) {
    const segment = segments[index] as Range;
    if (ms >= segment.s && ms < segment.e) return { index, at: (starts[index] as number) + (ms - segment.s) };
  }
  return null;
}

/** The length of the short, ms: the segments one after the other. */
export const segmentsLength = (segments: Range[]): number => segments.reduce((sum, segment) => sum + (segment.e - segment.s), 0);

/**
 * Where the time `shortMs` of the short falls on the project timeline: the segment and the project time. A time past the end lands just
 * before the end of the last segment (never on the edge, which belongs to nothing); null for a short without segments.
 */
export function projectTime(segments: Range[], shortMs: number): { index: number; ms: number } | null {
  if (segments.length === 0) return null;
  let left = Math.max(0, shortMs);
  for (const [index, segment] of segments.entries()) {
    const length = segment.e - segment.s;
    if (left < length) return { index, ms: segment.s + left };
    left -= length;
  }
  const last = segments.length - 1;
  const tail = segments[last] as Range;
  return { index: last, ms: Math.max(tail.s, tail.e - 1) };
}

/** The time on the short that the project time `ms` plays at; null when it is in none of the segments. */
export const shortTime = (segments: Range[], ms: number, from = 0): number | null => locate(segments, ms, from)?.at ?? null;

/** Whether the hook card is on screen at `shortMs` of the short: it has a text, and the time is inside the length the short chose (`effects.hookMs`). */
export const hookVisible = (model: Pick<ClipOverlayModel, "hook" | "effects">, shortMs: number): boolean => model.hook !== null && shortMs < model.effects.hookMs;

/** The index of the event on screen at `shortMs` of the short, or -1. */
export function eventAt(events: CaptionLine[], shortMs: number): number {
  return events.findIndex((event) => shortMs >= event.s && shortMs < event.e);
}

/** The text of an event as the overlay carries it (`data-text`): its lines joined by one space. */
export const eventText = (event: CaptionLine): string => event.lines.join(" ");

export interface ClipOverlay {
  /** Shows the overlay of a short (null: hides it). */
  show(model: ClipOverlayModel | null, segments: Range[]): void;
  /** Draws what belongs to the project time `ms`. */
  tick(ms: number): void;
  dispose(): void;
}

/** The overlay inside `host` (the preview's canvas, which has the shape of the short while a short plays). */
export function clipOverlay(host: HTMLElement): ClipOverlay {
  const caption = h("div", { class: "clip-caption", "data-testid": "pj-clip-caption", hidden: true });
  const hook = h("div", { class: "clip-hookcard", "data-testid": "pj-clip-hookcard", hidden: true });
  const bar = h("div", { class: "clip-progress", "data-testid": "pj-clip-progress", hidden: true });
  const dip = h("div", { class: "clip-dip", "data-testid": "pj-clip-join", hidden: true });
  const endTitle = h("p", { class: "clip-end-title" });
  const endLine = h("p", { class: "clip-end-line" });
  const endCard = h("div", { class: "clip-endcard", "data-testid": "pj-clip-endcard", hidden: true }, endTitle, endLine);
  const layer = h("div", { class: "clip-overlay", "data-testid": "pj-clip-overlay", hidden: true }, hook, caption, dip, bar, endCard);
  host.append(layer);
  let spans: ReturnType<typeof excerptSpans> = { starts: [], lengths: [], total: 0 };
  let zoomShown = 1;
  let model: ClipOverlayModel | null = null;
  let segments: Range[] = [];
  let segment = 0;
  let shownEvent = -2;
  let shownWord = -2;
  let hookShown = false;

  const scaleOf = (): number => (host.clientWidth > 0 && model ? host.clientWidth / model.canvas.width : 1);
  const px = (canvasPx: number): string => `${(canvasPx * scaleOf()).toFixed(2)}px`;

  function paintHook(visible: boolean): void {
    if (visible === hookShown) return;
    hookShown = visible;
    hook.hidden = !visible;
    if (visible && model?.hook) {
      // the card as the render lays it out: its lines and its box inside the safe area (a text that is too long is cut there too)
      const card = hookCardLayout(model.hook, model.canvas);
      hook.replaceChildren(...card.lines.map((line) => h("div", {}, line)));
      hook.style.fontSize = px(card.em);
      hook.style.left = `${((card.rect.x / model.canvas.width) * 100).toFixed(3)}%`;
      hook.style.top = `${((card.rect.y / model.canvas.height) * 100).toFixed(3)}%`;
      hook.style.width = `${((card.rect.w / model.canvas.width) * 100).toFixed(3)}%`;
      hook.style.right = "auto";
      hook.style.padding = px(card.pad);
      hook.dataset.lines = String(card.lines.length);
    }
  }

  /** The picture of the layout preview is every child of the host but the overlay: they are scaled together about the centre of the canvas, the captions are not (the render zooms the picture, then burns the captions in). */
  function zoom(scale: number): void {
    if (scale === zoomShown && scale === 1) return;
    zoomShown = scale;
    const cx = host.clientWidth / 2;
    const cy = host.clientHeight / 2;
    for (const child of Array.from(host.children) as HTMLElement[]) {
      if (child === layer) continue;
      child.style.transformOrigin = `${(cx - child.offsetLeft).toFixed(1)}px ${(cy - child.offsetTop).toFixed(1)}px`;
      child.style.transform = scale === 1 ? "" : `scale(${scale.toFixed(4)})`;
    }
  }

  function paintEffects(at: number): void {
    const effects = model?.effects;
    if (!model || !effects) return;
    bar.hidden = !effects.progressBar;
    if (effects.progressBar) {
      bar.style.height = px(PROGRESS_BAR_PX);
      bar.style.background = effects.accent ?? "";
      bar.style.width = `${(spans.total > 0 ? Math.min(100, (at / spans.total) * 100) : 0).toFixed(2)}%`;
    }
    zoom(effects.pushIn ? pushInScale(spans, at) : 1);
    const progress = transitionProgress(spans, effects.transitions, at);
    dip.hidden = progress === null;
    if (progress !== null) {
      dip.dataset.kind = effects.transitions;
      dip.dataset.progress = progress.toFixed(2);
      // a crossfade dips to dark over the join; a slide is a seam that crosses the frame from right to left
      if (effects.transitions === "crossfade") {
        dip.style.left = "0";
        dip.style.width = "100%";
        dip.style.opacity = (0.65 * (1 - Math.abs(progress * 2 - 1))).toFixed(2);
      } else {
        dip.style.opacity = "1";
        dip.style.width = "6%";
        dip.style.left = `${((1 - progress) * 100).toFixed(2)}%`;
      }
    }
  }

  function paintEnd(elapsed: number): void {
    const card = model?.effects.endCard;
    if (!model || !card) return;
    endTitle.textContent = card.title;
    endLine.textContent = card.line;
    endCard.style.fontSize = px(48);
    endCard.dataset.elapsed = String(Math.round(Math.min(elapsed, END_CARD_MS)));
    endCard.hidden = false;
    hook.hidden = true;
    hookShown = false;
    caption.hidden = true;
    shownEvent = -2;
    dip.hidden = true;
    bar.hidden = true;
    zoom(1);
  }

  function paintCaption(index: number, shortMs: number): void {
    if (!model?.style || index < 0) {
      caption.hidden = true;
      caption.removeAttribute("data-text");
      shownEvent = index;
      shownWord = -2;
      return;
    }
    const event = model.events[index] as CaptionLine;
    const style = model.style;
    const word = style.highlightMode === "none" ? -1 : event.words.findIndex((item) => shortMs >= item.s && shortMs < item.e);
    if (index === shownEvent && word === shownWord) return;
    const rebuild = index !== shownEvent;
    shownEvent = index;
    shownWord = word;
    if (rebuild) {
      const place = model.placements[index] as CaptionPlacement;
      const { canvas } = model;
      caption.hidden = false;
      caption.dataset.text = eventText(event);
      caption.dataset.event = String(index);
      caption.style.left = `${((place.rect.x / canvas.width) * 100).toFixed(3)}%`;
      caption.style.top = `${((place.rect.y / canvas.height) * 100).toFixed(3)}%`;
      caption.style.width = `${((place.rect.w / canvas.width) * 100).toFixed(3)}%`;
      caption.style.height = `${((place.rect.h / canvas.height) * 100).toFixed(3)}%`;
      caption.style.fontSize = px(place.em);
      caption.style.lineHeight = px(place.lineHeight);
      caption.style.fontFamily = `"${style.fontName}", system-ui, sans-serif`;
      caption.style.fontWeight = style.bold ? "700" : "400";
      caption.style.textTransform = style.uppercase ? "uppercase" : "none";
      caption.style.color = style.primary;
      caption.style.webkitTextStroke = style.box ? "" : `${px(place.outline * 1.5)} ${style.outline}`;
      caption.style.paintOrder = "stroke fill";
      caption.style.background = style.box ? `${style.box.color}${Math.round(style.box.alpha * 255).toString(16).padStart(2, "0")}` : "transparent";
    }
    // the words are rebuilt when the spoken word moves: it is coloured, and for karaoke the words before it too
    let flat = 0;
    const lines = event.lines.map((line) => {
      const spans = line.split(" ").map((text) => {
        const at = flat++;
        const on = style.highlightMode === "karaoke" ? word >= 0 && at <= word : at === word;
        // the pop preset also scales the word that is spoken now, as the render does for a moment
        const popped = style.pop === true && at === word;
        return h("span", { style: `${on ? `color:${style.highlight};` : ""}${popped ? `display:inline-block;transform:scale(${POP_SCALE / 100});` : ""}`, ...(popped ? { "data-pop": "1" } : {}) }, text);
      });
      return h("div", { class: "clip-caption-line" }, ...spans.flatMap((span, i) => (i === 0 ? [span] : [" ", span])));
    });
    setChildren(caption, ...lines);
  }

  return {
    show(next, nextSegments) {
      model = next;
      segments = nextSegments;
      segment = 0;
      shownEvent = -2;
      shownWord = -2;
      hookShown = false;
      layer.hidden = next === null;
      hook.hidden = true;
      caption.hidden = true;
      endCard.hidden = true;
      bar.hidden = true;
      dip.hidden = true;
      zoom(1);
      spans = next ? excerptSpans(nextSegments, next.sizes) : { starts: [], lengths: [], total: 0 };
      if (next === null) setChildren(caption);
    },
    tick(ms) {
      if (!model) return;
      // after the last excerpt the end card holds the picture, when it is chosen
      if (model.endElapsedMs !== null) return paintEnd(model.endElapsedMs);
      const found = locate(segments, ms, segment);
      if (found === null) return;
      segment = found.index;
      const at = found.at;
      paintHook(hookVisible(model, at));
      paintCaption(eventAt(model.events, at), at);
      paintEffects(at);
    },
    dispose() {
      zoom(1);
      layer.remove();
    },
  };
}

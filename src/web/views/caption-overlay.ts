// The live caption overlay and the hook card of the in-browser short preview. The events come from the same functions that
// burn the captions in (`layoutCaptions`, `captionPlacements` over `wordsOnSegments`), so the preview shows the words, the
// line breaks and the places of the render; only the pixels (the browser's font, no libass) differ.

import { captionPlacements, captionStyleById, layoutCaptions, type CaptionLine, type CaptionPlacement, type CaptionStyle } from "../../shared/captions.js";
import type { Range } from "../../shared/edl.js";
import { wordsOnSegments } from "../../shared/segments.js";
import type { Canvas } from "../../shared/safe-area.js";
import type { TranscriptWord } from "../../shared/transcript.js";
import { h, setChildren } from "../lib/dom.js";

/** The canvas of a short: what the vertical presets render. */
export const SHORT_CANVAS: Canvas = { width: 1080, height: 1920 };
/** How long the hook card stays over the start of the short. */
export const HOOK_CARD_MS = 2000;

/** What the preview of one short shows over the picture. */
export interface ClipOverlayModel {
  canvas: Canvas;
  style: CaptionStyle | null;
  /** Caption events on the timeline of the short. */
  events: CaptionLine[];
  placements: CaptionPlacement[];
  hook: string | null;
}

/** The overlay of a short made of `segments` (project timeline, in playing order): captions of `style` (null: none) and the hook card. */
export function buildOverlayModel(words: TranscriptWord[], segments: Range[], styleId: string | null, hook: string | null, canvas: Canvas = SHORT_CANVAS): ClipOverlayModel {
  const style = styleId === null ? null : captionStyleById(styleId);
  const events = style ? layoutCaptions(wordsOnSegments(words, segments), canvas, style) : [];
  return { canvas, style, events, placements: style ? captionPlacements(events, canvas, style) : [], hook: hook && hook.trim() !== "" ? hook.trim() : null };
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

/** The time on the short that the project time `ms` plays at; null when it is in none of the segments. */
export const shortTime = (segments: Range[], ms: number, from = 0): number | null => locate(segments, ms, from)?.at ?? null;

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
  const layer = h("div", { class: "clip-overlay", "data-testid": "pj-clip-overlay", hidden: true }, hook, caption);
  host.append(layer);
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
    if (visible && model) {
      hook.textContent = model.hook;
      hook.style.fontSize = px(56);
    }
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
        return h("span", { style: on ? `color:${style.highlight}` : "" }, text);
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
      if (next === null) setChildren(caption);
    },
    tick(ms) {
      if (!model) return;
      const found = locate(segments, ms, segment);
      if (found === null) return;
      segment = found.index;
      const at = found.at;
      paintHook(model.hook !== null && at < HOOK_CARD_MS);
      paintCaption(eventAt(model.events, at), at);
    },
    dispose() {
      layer.remove();
    },
  };
}

// The editor of the one open short, beside the list: the body (name, hook, captions, style, effects, format, fragments, delete) and the foot (what the
// render does now and the button that starts it). The panel owns the data and the saves; this module draws them and reports what the person did.

import { CAPTION_STYLES, type CaptionStyle } from "../../shared/captions.js";
import { REASON_TEXT, type ClipProject, type ClipSuggestion } from "../../shared/clips.js";
import type { Range } from "../../shared/edl.js";
import { END_LINE_MAX, HOOK_TEXT_MAX, hookTextOf, styleOf, type CaptionPosition, type JoinTransition, type ShortStyle } from "../../shared/effects.js";
import { presetById } from "../../shared/presets.js";
import type { JobRecord } from "../../shared/project.js";
import { h, setChildren } from "../lib/dom.js";
import { ACCENTS, CAPTION_POSITION_CHOICES, DEFAULT_ACCENT, FORMATS, HOOK_SECONDS_CHOICES, STYLE_DEFS, pluralForm, styleIdOf, withStyle, without, type StyleId } from "../lib/shorts-board.js";
import { captionStyleOf, isVideoShort, type ShortState } from "../lib/shorts-model.js";
import { encodePercent, etaWords, renderStage, stageWords, timeLine } from "../lib/shorts-time.js";
import { formatClock } from "../lib/time.js";
import { getLang, t, type MessageKey } from "../i18n/index.js";
import { failureBanner } from "./job-status.js";
import { banner } from "./layout.js";
import { barOf, STATE_LABEL, type BarHandle, type CardState } from "./short-card.js";

// ---- small parts --------------------------------------------------------------------------------------------------------------

const CAPTION_LABEL: Record<string, MessageKey> = { clean: "pj.cap.clean", "bold-box": "pj.cap.boldBox", pop: "pj.cap.pop", "karaoke-pop": "pj.cap.karaokePop", minimal: "pj.cap.minimal" };
/** The order of the caption tiles: the plain ones first, as in the design. */
const CAPTION_ORDER = ["clean", "bold-box", "pop", "karaoke-pop", "minimal"];
const STYLE_KEYS: Record<StyleId, { name: MessageKey; note: MessageKey }> = {
  none: { name: "sb.style.none", note: "sb.style.none.note" },
  clean: { name: "sb.style.clean", note: "sb.style.clean.note" },
  dynamic: { name: "sb.style.dynamic", note: "sb.style.dynamic.note" },
  endcard: { name: "sb.style.endcard", note: "sb.style.endcard.note" },
};
const JOIN_LABEL: Record<JoinTransition, MessageKey> = { cut: "sb.fx.join.cut", crossfade: "sb.fx.join.crossfade", slide: "sb.fx.join.slide" };
const POSITION_LABEL: Record<CaptionPosition, MessageKey> = { top: "sb.fx.capPos.top", center: "sb.fx.capPos.center", bottom: "sb.fx.capPos.bottom" };
const ACCENT_LABEL: Record<(typeof ACCENTS)[number]["id"], MessageKey> = { yellow: "sb.fx.accent.yellow", white: "sb.fx.accent.white", blue: "sb.fx.accent.blue", green: "sb.fx.accent.green" };
const FORMAT_LABEL: Record<(typeof FORMATS)[number]["id"], MessageKey> = { vertical: "sb.format.vertical", square: "sb.format.square", audio: "sb.format.audio" };

/** "1 fragment", "2 fragments", in the page's language and its plural forms. */
export const fragmentsWord = (count: number): string => t(`sb.frag.${pluralForm(getLang(), count)}`, { count });

/** The state of a short as a coloured pill. */
export function statePill(state: CardState, testId?: string): HTMLElement {
  return h("span", { class: "sb-pill", "data-s": state, "data-testid": testId }, t(STATE_LABEL[state]));
}

function section(title: string, note: string | null, testId: string, ...children: (Node | null)[]): HTMLElement {
  return h("section", { class: "sb-sec", "data-testid": testId }, h("div", { class: "sb-sec-head" }, h("h4", {}, title), note ? h("span", { class: "hint" }, note) : null), ...children);
}

function newBadge(): HTMLElement {
  return h("span", { class: "sb-new", "data-testid": "pj-cl-new" }, t("sb.new"));
}

interface SegItem {
  value: string;
  label: string;
  pressed: boolean;
  testId: string;
  disabled?: boolean;
}

/** A row of exclusive buttons. */
function seg(label: string, items: SegItem[], pick: (value: string) => void): HTMLElement {
  return h(
    "span",
    { class: "sb-seg", role: "group", "aria-label": label },
    ...items.map((item) => h("button", { type: "button", "aria-pressed": String(item.pressed), "data-testid": item.testId, "data-value": item.value, disabled: item.disabled === true, onclick: () => pick(item.value) }, item.label)),
  );
}

/** A switch with its title and a line under it. */
function switchRow(testId: string, title: string, note: string, checked: boolean, disabled: boolean, change: (on: boolean) => void, isNew = false): HTMLElement {
  const box = h("input", { type: "checkbox", "data-testid": testId, disabled });
  box.checked = checked;
  box.addEventListener("change", () => change(box.checked));
  return h("label", { class: "sb-switch" }, box, h("span", { class: "knob" }), h("b", {}, title, isNew ? newBadge() : null), h("small", {}, note));
}

function optRow(title: string, isNew: boolean, note: string, control: Node, testId: string): HTMLElement {
  return h("div", { class: "sb-opt", "data-testid": testId }, h("b", {}, title, isNew ? newBadge() : null), control, h("small", {}, note));
}

/** What a caption preset looks like, as three words on a dark ground (the same fields the renderer reads). */
function captionSample(style: CaptionStyle | null): HTMLElement {
  const sample = h("span", { class: "sb-cap-sample", "aria-hidden": "true" });
  if (!style) return (sample.append(h("span", { class: "off" }, t("sb.captions.sample.off"))), sample);
  const line = h("span", { class: "line" });
  line.style.fontSize = `${(0.5 + (style.fontSize - 44) / 140).toFixed(2)}rem`;
  line.style.fontWeight = style.bold ? "800" : "400";
  if (style.box) line.style.background = `${style.box.color}${Math.round(style.box.alpha * 255).toString(16).padStart(2, "0")}`;
  t("sb.captions.sample")
    .split(" ")
    .forEach((word, index) => {
      const lit = style.highlightMode === "word" ? index === 1 : style.highlightMode === "karaoke" ? index <= 1 : false;
      const el = h("span", { class: "w" }, style.uppercase ? word.toUpperCase() : word);
      el.style.color = lit ? style.highlight : style.primary;
      if (style.outlineWidth > 0) el.style.setProperty("-webkit-text-stroke", `${Math.min(1.2, style.outlineWidth / 5).toFixed(2)}px ${style.outline}`);
      if (lit && style.pop) el.style.transform = "scale(1.12)";
      line.append(el, " ");
    });
  sample.append(line);
  return sample;
}

/** What a named style looks like: the hook bar, the zoom frame, the progress line and the end card, drawn small. */
function styleSample(id: StyleId): HTMLElement {
  const def = STYLE_DEFS.find((item) => item.id === id)?.flags;
  const sample = h("span", { class: "sb-st-sample", "aria-hidden": "true" }, h("span", { class: "av" }));
  if (def?.hookCard) sample.append(h("span", { class: "hk" }));
  if (def?.pushIn) sample.append(h("span", { class: "zm" }));
  if (def?.progressBar) sample.append(h("span", { class: "pb" }));
  if (def?.endCard) sample.append(h("span", { class: "ec" }));
  return sample;
}

function tile(testId: string, pressed: boolean, disabled: boolean, onPick: () => void, sample: Node, name: string, note: string | null): HTMLElement {
  return h("button", { type: "button", class: "sb-tile", "aria-pressed": String(pressed), "data-testid": testId, disabled, onclick: onPick }, sample, h("b", {}, name), note ? h("small", {}, note) : null);
}

// ---- the fragments ---------------------------------------------------------------------------------------------------------------

export const rangesLine = (fragments: readonly Range[]): string => fragments.map((part) => `${formatClock(part.s)} → ${formatClock(part.e)}`).join(" · ");
export const totalMs = (fragments: readonly Range[]): number => fragments.reduce((sum, part) => sum + (part.e - part.s), 0);

function fragmentList(fragments: readonly Range[], reveal: (ms: number) => void): HTMLElement {
  return h(
    "ol",
    { class: "sb-frags", "data-testid": "pj-cl-segs" },
    ...fragments.map((part, index) =>
      h(
        "li",
        { "data-testid": "pj-cl-seg", "data-start": String(part.s), "data-end": String(part.e) },
        h("span", {}, t("sb.frags.item", { n: index + 1, start: formatClock(part.s), end: formatClock(part.e), length: formatClock(part.e - part.s) })),
        h("button", { type: "button", class: "sb-link", "data-testid": "pj-cl-frag-show", onclick: () => reveal(part.s) }, t("sb.frags.show")),
      ),
    ),
  );
}

// ---- the body of a saved short -----------------------------------------------------------------------------------------------------

/** What the person typed and the page did not save yet: the fields show it instead of the saved text (a redraw must not take it away). */
export interface Drafts {
  name?: string;
  hook?: string;
  endLine?: string;
}

export interface SavedBodyData {
  clip: ClipProject;
  state: ShortState;
  hasVideo: boolean;
  transcriptDone: boolean;
  fragments: Range[];
  drafts: Drafts;
  foldOpen: boolean;
}

export interface SavedBodyHandlers {
  text(field: "name" | "hook" | "endLine", value: string, commit: boolean): void;
  style(change: (style: ShortStyle) => ShortStyle): void;
  preset(preset: string): void;
  reveal(ms: number): void;
  remove(): void;
  fold(open: boolean): void;
}

export interface SavedBody {
  el: HTMLElement;
  /** Where the full edit (the studio render) goes; the panel fills it. */
  studio: HTMLElement;
}

/** What decides the shape of a saved short's body: everything but the text the person is typing (that is not drawn again from the saved copy). */
export function savedBodySignature(data: SavedBodyData): string {
  return JSON.stringify([data.clip.id, data.state, data.clip.preset, without(styleOf(data.clip), "endLine"), data.fragments, data.hasVideo, data.transcriptDone, getLang()]);
}

export function savedBody(data: SavedBodyData, handlers: SavedBodyHandlers): SavedBody {
  const { clip } = data;
  const style = styleOf(clip);
  const video = isVideoShort(clip);
  const several = data.fragments.length > 1;
  const fx = video;

  const name = h("input", { type: "text", class: "sb-name", "data-testid": "pj-cl-name", "data-field": "name", maxlength: "120", "aria-label": t("sb.ed.name") });
  name.value = data.drafts.name ?? clip.name;
  name.addEventListener("input", () => handlers.text("name", name.value, false));
  name.addEventListener("change", () => handlers.text("name", name.value, true));
  const head = h(
    "div",
    { class: "sb-head" },
    h("div", { class: "sb-head-top" }, name, statePill(data.state, "pj-cl-state")),
    h("span", { class: "sb-meta", "data-testid": "pj-cl-meta" }, t("sb.ed.meta", { ranges: rangesLine(data.fragments), total: formatClock(totalMs(data.fragments)), fragments: fragmentsWord(data.fragments.length) })),
  );

  // the hook: the text of the card over the first seconds; empty means no card
  const hookInput = h("input", { type: "text", class: "sb-input", "data-testid": "pj-cl-hook-text", "data-field": "hook", maxlength: String(HOOK_TEXT_MAX), placeholder: t("pj.cl.hook.empty"), "aria-label": t("pj.cl.hook.label", { max: HOOK_TEXT_MAX }), disabled: !video });
  hookInput.value = data.drafts.hook ?? hookTextOf(clip);
  const hookCount = h("span", { class: "sb-hook-count", "data-testid": "pj-cl-hook-count" }, t("sb.hook.count", { count: hookInput.value.length, max: HOOK_TEXT_MAX }));
  hookInput.addEventListener("input", () => {
    hookCount.textContent = t("sb.hook.count", { count: hookInput.value.length, max: HOOK_TEXT_MAX });
    handlers.text("hook", hookInput.value, false);
  });
  hookInput.addEventListener("change", () => handlers.text("hook", hookInput.value, true));
  const hookSection = section(t("sb.hook.title"), t("sb.hook.note"), "pj-cl-hook", h("div", { class: "sb-hook-field" }, hookInput, hookCount), video && !style.hookCard ? h("p", { class: "hint", "data-testid": "pj-cl-hook-off" }, t("sb.hook.off")) : null);

  // the captions: one tile per preset of the renderer, and none
  const picked = captionStyleOf(clip, data.transcriptDone);
  const captionOff = !video || !data.transcriptDone;
  const captionTiles = [
    ...CAPTION_ORDER.map((id) => CAPTION_STYLES.find((item) => item.id === id)).filter((item): item is CaptionStyle => item !== undefined).map((item) => tile(`pj-cl-cap-${item.id}`, picked === item.id, captionOff, () => handlers.style((current) => ({ ...current, captions: item.id })), captionSample(item), CAPTION_LABEL[item.id] ? t(CAPTION_LABEL[item.id] as MessageKey) : item.label, null)),
    tile("pj-cl-cap-off", picked === "off", captionOff, () => handlers.style((current) => ({ ...current, captions: "off" })), captionSample(null), t("pj.cl.captions.off"), null),
  ];
  const captionsSection = section(t("sb.captions.title"), t("sb.captions.note"), "pj-cl-captions", h("div", { class: "sb-tiles", "data-testid": "pj-cl-captions-tiles" }, ...captionTiles));

  // the style: four named combinations of the effect flags; "Custom" when the flags match none
  const named = styleIdOf(style, several);
  const styleTiles = STYLE_DEFS.map(({ id }) => tile(`pj-cl-style-${id}`, named === id, !fx, () => handlers.style((current) => withStyle(current, id)), styleSample(id), t(STYLE_KEYS[id].name), t(STYLE_KEYS[id].note)));
  const styleSection = section(t("sb.style.title"), named === null ? t("sb.style.custom") : null, "pj-cl-style", h("div", { class: "sb-tiles", "data-testid": "pj-cl-style-tiles" }, ...styleTiles));

  // "Customize": the switches of the effects, and the options that are new
  const hookSeconds = style.hookSeconds ?? 2;
  const joins = several
    ? h(
        "div",
        { class: "sb-opt", "data-testid": "pj-cl-fx-joins" },
        h("b", {}, t("sb.fx.joins")),
        seg(t("sb.fx.joins"), (["cut", "crossfade", "slide"] as const).map((kind) => ({ value: kind, label: t(JOIN_LABEL[kind]), pressed: style.transitions === kind, testId: `pj-cl-fx-join-${kind}`, disabled: !fx })), (kind) => handlers.style((current) => ({ ...current, transitions: kind as JoinTransition }))),
        h("small", {}, t("sb.fx.joins.note")),
      )
    : h("div", { class: "sb-opt", "data-testid": "pj-cl-fx-joins" }, h("b", {}, t("sb.fx.joins")), h("span", { class: "hint" }, t("sb.fx.joins.none")), h("small", {}, t("sb.fx.joins.one")));
  const endLineInput = h("input", { type: "text", class: "sb-input", "data-testid": "pj-cl-fx-endline", "data-field": "endLine", maxlength: String(END_LINE_MAX), placeholder: t("pj.cl.fx.endLine"), "aria-label": t("sb.fx.endLine"), disabled: !fx });
  endLineInput.value = data.drafts.endLine ?? style.endLine ?? "";
  endLineInput.addEventListener("input", () => handlers.text("endLine", endLineInput.value, false));
  endLineInput.addEventListener("change", () => handlers.text("endLine", endLineInput.value, true));
  const captionsOn = fx && data.transcriptDone && picked !== "off";
  const custom = h(
    "div",
    { class: "sb-fx-new", "data-testid": "pj-cl-fx-new" },
    style.endCard ? h("div", { class: "sb-opt sb-opt-full", "data-testid": "pj-cl-fx-endline-row" }, h("b", {}, t("sb.fx.endLine"), newBadge()), endLineInput, h("small", {}, t("sb.fx.endLine.note", { line: t("pj.cl.fx.endLine") }))) : null,
    optRow(
      t("sb.fx.capPos"),
      true,
      t("sb.fx.capPos.note"),
      seg(
        t("sb.fx.capPos"),
        CAPTION_POSITION_CHOICES.map((position) => ({ value: position ?? "style", label: position === null ? t("sb.fx.capPos.style") : t(POSITION_LABEL[position]), pressed: (style.captionPosition ?? null) === position, testId: `pj-cl-fx-cappos-${position ?? "style"}`, disabled: !captionsOn })),
        (value) => handlers.style((current) => withPosition(current, value === "style" ? null : (value as CaptionPosition))),
      ),
      "pj-cl-fx-cappos",
    ),
    optRow(
      t("sb.fx.accent"),
      true,
      t("sb.fx.accent.note"),
      h(
        "span",
        { class: "sb-swatches", role: "group", "aria-label": t("sb.fx.accent") },
        ...ACCENTS.map((accent) => {
          const on = (style.accent ?? DEFAULT_ACCENT).toUpperCase() === accent.value;
          const swatch = h("button", { type: "button", "aria-pressed": String(on), "aria-label": t(ACCENT_LABEL[accent.id]), title: t(ACCENT_LABEL[accent.id]), "data-testid": `pj-cl-fx-accent-${accent.id}`, "data-value": accent.value, disabled: !fx, onclick: () => handlers.style((current) => ({ ...current, accent: accent.value })) });
          swatch.style.background = accent.value;
          return swatch;
        }),
      ),
      "pj-cl-fx-accent",
    ),
    optRow(
      t("sb.fx.hookLen"),
      true,
      t("sb.fx.hookLen.note"),
      seg(
        t("sb.fx.hookLen"),
        HOOK_SECONDS_CHOICES.map((seconds) => ({ value: String(seconds), label: t("sb.fx.hookLen.value", { seconds }), pressed: hookSeconds === seconds, testId: `pj-cl-fx-hooklen-${seconds}`, disabled: !fx || !style.hookCard })),
        (value) => handlers.style((current) => ({ ...current, hookSeconds: Number(value) as 2 | 3 | 4 })),
      ),
      "pj-cl-fx-hooklen",
    ),
    switchRow("pj-cl-fx-fade", t("sb.fx.fade"), t("sb.fx.fade.note"), style.audioFade === true, false, (on) => handlers.style((current) => ({ ...current, audioFade: on })), true),
  );
  const effects = h(
    "details",
    { class: "sb-fold", "data-testid": "pj-cl-fx", open: data.foldOpen },
    h("summary", {}, t("sb.fx.title")),
    h(
      "div",
      {},
      switchRow("pj-cl-fx-hook", t("sb.fx.hook"), t("sb.fx.hook.note", { seconds: hookSeconds }), style.hookCard, !fx, (on) => handlers.style((current) => ({ ...current, hookCard: on }))),
      joins,
      switchRow("pj-cl-fx-pushin", t("sb.fx.pushIn"), t("sb.fx.pushIn.note"), style.pushIn, !fx, (on) => handlers.style((current) => ({ ...current, pushIn: on }))),
      switchRow("pj-cl-fx-progress", t("sb.fx.progress"), t("sb.fx.progress.note"), style.progressBar, !fx, (on) => handlers.style((current) => ({ ...current, progressBar: on }))),
      switchRow("pj-cl-fx-endcard", t("sb.fx.endCard"), t("sb.fx.endCard.note"), style.endCard, !fx, (on) => handlers.style((current) => ({ ...current, endCard: on }))),
      custom,
    ),
  );
  effects.addEventListener("toggle", () => handlers.fold(effects.open));

  // the format: vertical, square or audio only; a preset from before these three shows as its own button
  const known = FORMATS.some((format) => format.preset === clip.preset);
  const formatItems: SegItem[] = FORMATS.map((format) => ({ value: format.preset, label: t(FORMAT_LABEL[format.id]), pressed: clip.preset === format.preset, testId: `pj-cl-format-${format.id}`, disabled: format.video && !data.hasVideo }));
  if (!known) formatItems.push({ value: clip.preset, label: presetById(clip.preset)?.label ?? clip.preset, pressed: true, testId: "pj-cl-format-other" });
  const formatSection = section(t("sb.format.title"), null, "pj-cl-preset", seg(t("sb.format.title"), formatItems, (preset) => handlers.preset(preset)));

  const fragmentsSection = section(t("sb.frags.title"), null, "pj-cl-fragments", fragmentList(data.fragments, handlers.reveal), h("p", { class: "hint", "data-testid": "pj-cl-range-note" }, t("sb.frags.note")));

  const studio = h("div", { class: "stack", "data-testid": "pj-cl-studio-host" });
  const remove = h(
    "div",
    { class: "sb-delete" },
    h("button", { type: "button", class: "sb-link sb-danger", "data-testid": "pj-cl-delete", onclick: () => handlers.remove() }, t("pj.cl.delete")),
    h("span", { class: "hint" }, t("sb.delete.hint")),
  );
  const el = h("div", { class: "sb-body" }, head, hookSection, captionsSection, styleSection, effects, formatSection, fragmentsSection, studio, remove);
  return { el, studio };
}

const withPosition = (style: ShortStyle, position: CaptionPosition | null): ShortStyle => (position === null ? without(style, "captionPosition") : { ...style, captionPosition: position });

// ---- the body of a proposal ----------------------------------------------------------------------------------------------------------

export interface ProposalBodyData {
  clip: ClipSuggestion;
  fragments: Range[];
  speakers: string;
  outdated: string | null;
  hook: string;
  list: "rule" | "model";
}

export function proposalBody(data: ProposalBodyData, reveal: (ms: number) => void): HTMLElement {
  const { clip } = data;
  const head = h(
    "div",
    { class: "sb-head" },
    h("div", { class: "sb-head-top" }, h("h3", { class: "sb-title", "data-testid": "pj-cl-name" }, clip.title), statePill("proposal", "pj-cl-state")),
    h("span", { class: "sb-meta", "data-testid": "pj-cl-meta" }, [t("sb.ed.meta", { ranges: rangesLine(data.fragments), total: formatClock(totalMs(data.fragments)), fragments: fragmentsWord(data.fragments.length) }), data.speakers].filter(Boolean).join(" · ")),
  );
  const lang = getLang();
  const why = h(
    "section",
    { class: "sb-why", "data-testid": "pj-cl-why-box" },
    h("b", {}, t("sb.why.title")),
    clip.why ? h("span", { "data-testid": "pj-cl-why" }, clip.why) : null,
    data.outdated ? h("span", { class: "hint", "data-testid": "pj-cl-ed-outdated", "data-reason": data.outdated }, t(`pj.cl.model.outdated.${data.outdated}` as MessageKey)) : null,
    h("ul", { "aria-label": t("sb.why.title") }, ...clip.reasons.map((key) => h("li", { "data-reason": key }, REASON_TEXT[key]?.[lang] ?? key))),
  );
  const fragments = section(t("sb.frags.title"), null, "pj-cl-fragments", fragmentList(data.fragments, reveal), h("p", { class: "hint", "data-testid": "pj-cl-range-note" }, t("sb.frags.note")));
  const hook = section(t("sb.prop.hook"), null, "pj-cl-hook-box", h("p", { class: "sb-hook-prop", "data-testid": "pj-cl-hook" }, data.hook === "" ? t("pj.cl.hook.empty") : `“${data.hook}”`), h("p", { class: "hint" }, t("sb.prop.hook.note")));
  return h("div", { class: "sb-body", "data-list": data.list }, head, why, fragments, hook);
}

// ---- the foot ----------------------------------------------------------------------------------------------------------------------------

export interface FootData {
  kind: "proposal" | "saved";
  state: CardState;
  changed: boolean;
  /** The queued or running render, or the one that failed. */
  job: JobRecord | undefined;
  position: { n: number; m: number } | null;
  /** When the file was made, in the page's language; null without a file. */
  when: string | null;
  /** The time a render takes, as "0:25". */
  estimate: string;
  /** What waits before this render, as a sentence's list ("render “A”, render “B”"); empty for none. */
  ahead: string;
  canRender: boolean;
  nowMs: number;
}

export interface FootHandlers {
  render(): void;
  cancel(job: JobRecord): void;
  keep(): void;
  discard(): void;
}

export interface FootHandle {
  el: HTMLElement;
  patch(data: FootData): void;
}

const STAGE_NOTE: Record<"loudness" | "encode" | "save", MessageKey> = { loudness: "sb.foot.note.loudness", encode: "sb.foot.note.video", save: "sb.foot.note.save" };
const STEP_ORDER = ["loudness", "encode", "save"] as const;

export function shortFoot(handlers: FootHandlers): FootHandle {
  const el = h("div", { class: "sb-foot", "data-testid": "pj-cl-foot" });
  let structure = "";
  let live: { stage?: HTMLElement; time?: HTMLElement; eta?: HTMLElement; bar?: BarHandle; steps?: HTMLElement[]; note?: HTMLElement } = {};

  function renderButton(data: FootData, label: string, primary = true): HTMLElement {
    return h("button", { type: "button", class: primary ? "btn btn-primary" : "btn", "data-testid": "pj-cl-render", disabled: !data.canRender, onclick: () => handlers.render() }, label);
  }
  const cancelButton = (job: JobRecord): HTMLElement => h("button", { type: "button", class: "btn", "data-testid": "pj-cl-cancel", onclick: () => handlers.cancel(job) }, t("pj.cancel"));

  function build(data: FootData): void {
    live = {};
    const job = data.job;
    if (data.kind === "proposal") {
      setChildren(
        el,
        h(
          "div",
          { class: "sb-foot-row" },
          h("button", { type: "button", class: "btn btn-primary", "data-testid": "pj-cl-foot-save", onclick: () => handlers.keep() }, t("sb.prop.keepEdit")),
          h("button", { type: "button", class: "btn", "data-testid": "pj-cl-foot-discard", onclick: () => handlers.discard() }, t("pj.cl.discard")),
        ),
        data.position ? h("p", { class: "hint", "data-testid": "pj-cl-position" }, t("sb.prop.pos", { n: data.position.n, m: data.position.m })) : null,
      );
      return;
    }
    if (data.state === "queued" && job) {
      live.eta = h("span", { class: "sb-foot-eta", "data-testid": "pj-cl-eta" });
      el.replaceChildren(
        h("div", { class: "sb-foot-row" }, statePill("queued"), h("b", { class: "sb-stage" }, t("sb.foot.queued")), live.eta),
        h("p", { class: "hint", "data-testid": "pj-cl-progress", "data-status": "queued" }, data.ahead === "" ? "" : t("sb.foot.queued.ahead", { names: data.ahead })),
        h("div", { class: "sb-foot-row" }, h("p", { class: "hint sb-grow" }, t("sb.foot.queued.note")), cancelButton(job)),
      );
      return;
    }
    if (data.state === "rendering" && job) {
      const stage = renderStage(job);
      live.steps = STEP_ORDER.map((id, index) => h("span", { "data-testid": `pj-cl-step-${id}` }, t((["sb.step.loudness", "sb.step.video", "sb.step.save"] as const)[index] as MessageKey)));
      live.stage = h("span", {});
      live.time = h("span", { class: "sb-time", "data-testid": "pj-cl-time" });
      live.bar = barOf("pj-cl-bar");
      live.note = h("p", { class: "hint", "data-testid": "pj-cl-stage-note" }, t(STAGE_NOTE[stage === "queued" ? "loudness" : stage]));
      el.replaceChildren(
        h("div", { class: "sb-steps" }, ...live.steps),
        h("div", { class: "sb-foot-row" }, h("b", { class: "sb-stage", "data-testid": "pj-cl-progress", "data-status": "running" }, h("span", { class: "sb-spin", "aria-hidden": "true" }), live.stage), live.time),
        live.bar.el,
        h("div", { class: "sb-foot-row" }, live.note, cancelButton(job)),
      );
      return;
    }
    if (data.state === "done") {
      const row = h("div", { class: "sb-foot-row" }, statePill("done"), data.when ? h("span", { class: "hint", "data-testid": "pj-cl-file-when" }, t("sb.foot.done", { when: data.when })) : null);
      if (!data.changed) {
        row.append(h("b", { class: "sb-current", "data-testid": "pj-cl-current" }, t("sb.foot.current")));
        el.replaceChildren(row);
        return;
      }
      el.replaceChildren(row, banner("warn", t("sb.changed.banner"), "pj-cl-changed-banner"), h("div", { class: "sb-foot-row" }, renderButton(data, t("sh.render.again", { time: data.estimate }))));
      return;
    }
    if (data.state === "deleted") {
      el.replaceChildren(
        h("div", { class: "sb-foot-row" }, statePill("deleted"), h("span", { class: "hint", "data-testid": "pj-cl-deleted" }, t("sb.foot.deleted"))),
        h("div", { class: "sb-foot-row" }, renderButton(data, t("sh.render.again", { time: data.estimate }))),
      );
      return;
    }
    if (data.state === "failed") {
      el.replaceChildren(failureBanner("pj.cl.failed", job?.error, "pj-cl-failed"), h("div", { class: "sb-foot-row" }, renderButton(data, t("pj.cl.run.retry"))));
      return;
    }
    el.replaceChildren(h("div", { class: "sb-foot-row" }, h("p", { class: "hint sb-grow", "data-testid": "pj-cl-estimate" }, `${t("sh.eta.estimate", { time: data.estimate })}. ${t("sb.foot.approved")}`), renderButton(data, t("pj.cl.render"))));
  }

  function patchLive(data: FootData): void {
    const job = data.job;
    if (!job) return;
    if (live.eta) live.eta.textContent = etaWords(job);
    if (live.stage) {
      const words = stageWords(job);
      if (live.stage.textContent !== words) live.stage.textContent = words;
      const stage = renderStage(job);
      const at = STEP_ORDER.indexOf(stage === "queued" ? "loudness" : stage);
      live.steps?.forEach((step, index) => step.setAttribute("data-st", index < at ? "done" : index === at ? "now" : ""));
      live.bar?.set(stage === "encode" ? encodePercent(job) : null);
      const note = live.note;
      const text = t(STAGE_NOTE[stage === "queued" ? "loudness" : stage]);
      if (note && note.textContent !== text) note.textContent = text;
    }
    if (live.time) {
      const text = timeLine(job, data.nowMs);
      if (live.time.textContent !== text) live.time.textContent = text;
    }
  }

  return {
    el,
    patch(data) {
      const next = JSON.stringify([data.kind, data.state, data.changed, data.job?.id, data.job ? renderStage(data.job) : null, data.job?.status, data.job?.error, data.position, data.when, data.estimate, data.ahead, data.canRender, getLang()]);
      if (next !== structure) {
        structure = next;
        build(data);
      }
      patchLive(data);
    },
  };
}

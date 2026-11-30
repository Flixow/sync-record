import { keepOnly, removeRange, restoreRange, type Range } from "../../shared/edl.js";
import {
  clampZoom,
  combineLevels,
  commonOf,
  dragRange,
  fitPxPerSec,
  layoutOverride,
  levelBars,
  MIN_SELECTION_MS,
  msToPx,
  participantLanes,
  pxToMs,
  removedAt,
  resizeCut,
  sceneRange,
  scenesIn,
  soundRuns,
  sourceOverride,
  sourceOwner,
  tickStepMs,
  touchesOverride,
  windowColumns,
  type CutSnaps,
  type ParticipantLanes,
  type SoundRun,
  type Span,
} from "../../shared/episode-timeline.js";
import { LAYOUT_IDS, type LayoutId } from "../../shared/layout.js";
import { boostLevels, boostsDb } from "../../shared/mic-balance.js";
import type { ProjectFile } from "../../shared/project.js";
import type { Scene } from "../../shared/scenes.js";
import { START_NOTE_THRESHOLD_MS } from "../../shared/start-notes.js";
import { SCENE_LOOKS, type SceneLook } from "../../shared/studio-scene.js";
import { lookNoticeLines, projectHasStudio } from "../lib/look-notice.js";
import { h, setChildren } from "../lib/dom.js";
import { historyKey } from "../lib/keys.js";
import { isMacSecondaryClick } from "../lib/menu-model.js";
import type { ProjectApi } from "../lib/project-api.js";
import type { SceneState } from "../lib/scene-state.js";
import { formatClock, formatSeconds } from "../lib/time.js";
import { t } from "../i18n/index.js";
import { isStartOfParticipant, startNoteText } from "../lib/start-note-text.js";
import { openMenu, type MenuEntry } from "./context-menu.js";
import type { PreviewSource } from "./layout-preview.js";
import type { Stage } from "./stage.js";

const PALETTE = ["#2563eb", "#d97706", "#059669", "#9333ea", "#db2777", "#0891b2"];
const HEIGHT = { ruler: 24, picture: 46, sound: 26, audio: 40, camera: 20, screen: 20 } as const;
const FALLBACK = PALETTE[0] as string;
const DRAG_PX = 4;
const KEY_STEP_MS = 1000;
const KEY_STEP_BIG_MS = 10_000;
const BUTTON_ZOOM = 1.6;
const WHEEL_ZOOM = 1.25;
const FOLLOW_MARGIN = 0.1;
const FOLLOW_LANDING = 0.25;
/** A touch held this long without moving opens the menu. */
const LONG_PRESS_MS = 550;
/** The menu a long press or a Ctrl+click opens is not opened again by the contextmenu event that follows it. */
const MENU_DEBOUNCE_MS = 600;
/** A cut handle pulls to a word edge this near (screen pixels). */
const SNAP_PX = 8;

type LaneKind = keyof typeof HEIGHT;

export interface SceneBoard {
  state: SceneState;
  sources: PreviewSource[];
}

export interface EpisodeTimeline {
  /** The toolbar, the position slider and the lanes: the part that is docked under the player. */
  el: HTMLElement;
  /** The editor of the selected stretch (shown while there is a selection): it belongs in the inspector beside the player. */
  inspector: HTMLElement;
  /** How the timeline works: a hint and a guide, for the foot of the inspector. */
  help: HTMLElement;
  /** The words of the transcript (project time): the handles of a cut snap to their edges. Without them the handles move freely. */
  setWords(words: { s: number; e: number }[]): void;
  dispose(): void;
}

interface Row {
  kind: LaneKind;
  testId: string;
  label: string;
  sub: string;
  color: string | null;
  lane: HTMLElement;
  /** The participant whose lane it is (audio, camera, screen), else null. */
  owner: string | null;
}

const option = (value: string, label: string): HTMLOptionElement => h("option", { value }, label);

/**
 * The episode as a video editor shows it: a ruler, the program lanes (the picture the episode shows and whose voice carries it),
 * and per participant a sound, camera and screen lane. The lanes share one time axis that zooms and scrolls. A click moves the
 * playhead of the player; a drag selects a stretch whose picture and layout can be changed (the scene plan's own overrides, with its undo).
 */
export function episodeTimeline(api: ProjectApi, stg: Stage, project: ProjectFile, board: SceneBoard | null): EpisodeTimeline {
  const durationMs = stg.durationMs;
  const people = participantLanes(project);
  const colorOf = new Map(people.map((person, index) => [person.participantId, PALETTE[index % PALETTE.length] as string]));
  const sourceById = new Map((board?.sources ?? []).map((source) => [source.id, source]));
  let pps = 1;
  let viewport = 0;
  let selection: Span | null = null;
  let disposed = false;
  let frame = 0;
  let removed: Range[] = [];
  let snaps: { starts: number[]; ends: number[] } | null = null;
  let markIn: number | null = null;
  let markOut: number | null = null;
  /** Which edit the keyboard undo belongs to: the one that changed last (a scene change, or a cut). */
  let lastEdit: "scene" | "cut" = "cut";
  let seenPlan: unknown = null;
  let seenEdl: unknown = null;
  let lastMenuAt = -Infinity;
  const mac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  let runs: SoundRun[] = [];
  let personPeaks: (Uint8Array | null)[] = people.map(() => null);

  const content = h("div", { class: "etl-content", "data-testid": "pj-tl-content" });
  const scroller = h("div", { class: "etl-scroller", tabindex: 0, role: "group", "aria-label": t("tl.lanes"), "data-testid": "pj-tl-lanes" }, content);
  const labels = h("div", { class: "etl-labels" });
  const overlay = h("div", { class: "etl-overlay" });
  const playhead = h("div", { class: "etl-playhead", "data-testid": "pj-tl-playhead" });
  const selectionBox = h("div", { class: "etl-selection", hidden: true, "data-testid": "pj-tl-selection" });
  overlay.append(selectionBox, playhead);

  const rows: Row[] = [];
  const addRow = (kind: LaneKind, testId: string, label: string, sub: string, color: string | null, owner: string | null = null): Row => {
    const lane = h("div", { class: `etl-lane etl-lane-${kind}`, "data-lane": kind, "data-testid": testId });
    lane.style.height = `${HEIGHT[kind]}px`;
    const row: Row = { kind, testId, label, sub, color, lane, owner };
    rows.push(row);
    return row;
  };

  addRow("ruler", "pj-tl-ruler", "", "", null);
  const pictureRow = board ? addRow("picture", "pj-tl-picture", t("tl.lane.picture"), "", null) : null;
  const soundRow = addRow("sound", "pj-tl-sound", t("tl.lane.sound"), "", null);
  const audioRows = new Map<string, Row>();
  const spanRows: { row: Row; spans: Span[] }[] = [];
  for (const person of people) {
    const color = colorOf.get(person.participantId) ?? FALLBACK;
    if (person.audio.length > 0) audioRows.set(person.participantId, addRow("audio", `pj-tl-audio-${person.participantId}`, person.name, t("tl.lane.audio"), color, person.participantId));
    if (person.camera.length > 0) spanRows.push({ row: addRow("camera", `pj-tl-camera-${person.participantId}`, person.name, t("tl.lane.camera"), color, person.participantId), spans: person.camera });
    if (person.screen.length > 0) spanRows.push({ row: addRow("screen", `pj-tl-screen-${person.participantId}`, person.name, t("tl.lane.screen"), color, person.participantId), spans: person.screen });
  }
  // the empty lead of a late participant's lanes says why it is empty; the sentence is read out once per participant (on their first lane)
  const leads: { row: Row; el: HTMLElement; ms: number }[] = [];
  const told = new Set<string>();
  for (const row of rows) {
    if (row.owner === null || row.kind === "screen") continue;
    const note = (project.startNotes ?? []).find((candidate) => isStartOfParticipant(candidate) && candidate.participantId === row.owner);
    if (!note) continue;
    const own = project.sources.filter((source) => source.participantId === row.owner && (row.kind === "camera" ? source.kind === "camera" && source.hasVideo : source.kind !== "screen" && source.audio !== null));
    const ms = Math.min(...own.map((source) => source.offsetMs));
    if (!(ms > START_NOTE_THRESHOLD_MS)) continue;
    const el = h("div", { class: `etl-lead etl-lead-${row.kind}`, "data-testid": `pj-tl-lead-${row.owner}-${row.kind}` }, startNoteText(note));
    if (told.has(row.owner)) el.setAttribute("aria-hidden", "true");
    told.add(row.owner);
    leads.push({ row, el, ms });
  }
  for (const row of rows) {
    content.append(row.lane);
    const label = h("div", { class: `etl-label etl-label-${row.kind}` });
    label.style.height = `${HEIGHT[row.kind] - 1}px`;
    if (row.color) label.style.setProperty("--etl-c", row.color);
    if (row.label) setChildren(label, h("span", { class: "etl-label-name" }, row.label), row.sub ? h("span", { class: "etl-label-sub" }, row.sub) : null);
    labels.append(label);
  }
  content.append(overlay);

  const canvases = new Map<Row, HTMLCanvasElement>();
  for (const row of rows) {
    if (row.kind === "ruler" || row.kind === "sound" || row.kind === "audio") {
      const canvas = h("canvas", { class: "etl-canvas", "aria-hidden": "true" });
      canvas.style.height = `${HEIGHT[row.kind]}px`;
      canvases.set(row, canvas);
      row.lane.append(canvas);
    }
  }

  const readout = h("span", { class: "hint etl-readout", "data-testid": "pj-tl-readout" });
  const scrub = h("input", {
    type: "range",
    class: "etl-scrub",
    min: 0,
    max: Math.max(1, Math.round(durationMs)),
    step: 100,
    value: 0,
    "aria-label": t("tl.scrub"),
    "data-testid": "pj-tl-scrub",
    oninput: () => stg.seek(Number(scrub.value)),
  });

  const button = (testId: string, text: string, onclick: () => void): HTMLButtonElement => h("button", { type: "button", class: "btn btn-small", "data-testid": testId, onclick }, text);
  const zoomOut = button("pj-tl-zoom-out", t("tl.zoom.out"), () => zoomBy(1 / BUTTON_ZOOM));
  const zoomIn = button("pj-tl-zoom-in", t("tl.zoom.in"), () => zoomBy(BUTTON_ZOOM));
  const zoomFit = button("pj-tl-zoom-fit", t("tl.zoom.fit"), () => setZoom(fitPxPerSec(durationMs, viewport), stg.audio.currentTime * 1000));
  const follow = h("input", { type: "checkbox", checked: stg.follow.enabled, "data-testid": "pj-tl-follow", onchange: () => stg.follow.set(follow.checked) });
  const state = board?.state ?? null;
  const undoButton = button("pj-tl-undo", t("pj.lay.undo"), () => state?.undo());
  const redoButton = button("pj-tl-redo", t("pj.lay.redo"), () => state?.redo());
  const allAuto = button("pj-tl-all-auto", t("tl.allAuto"), () => state?.clearOverrides());
  const saveStatus = h("span", { class: "pill", "data-testid": "pj-tl-save" });
  const cutButton = button("pj-tl-cut", t("tl.cut.selection"), () => cutSelection());
  const keepButton = button("pj-tl-keep", t("tl.keep.selection"), () => keepSelection());
  const restoreButton = button("pj-tl-restore", t("tl.restore.selection"), () => restoreSelection());
  const markHint = h("span", { class: "hint etl-mark", hidden: true, "data-testid": "pj-tl-mark" });

  const selRange = h("span", { class: "etl-sel-range", "data-testid": "pj-tl-sel-range" });
  const sourceSelect = h("select", { "aria-label": t("tl.sel.source"), "data-testid": "pj-tl-sel-source", onchange: () => applySource() }, option("", t("tl.sel.mixed")), ...(board?.sources ?? []).map((source) => option(source.id, source.name)));
  const layoutSelect = h("select", { "aria-label": t("tl.sel.layout"), "data-testid": "pj-tl-sel-layout", onchange: () => applyLayout() }, option("", t("tl.sel.mixed")), ...LAYOUT_IDS.map((id) => option(id, t(`pj.lay.layout.${id}`))));
  const withStudio = projectHasStudio(project);
  const lookSelect = h("select", { "aria-label": t("tl.sel.look"), "data-testid": "pj-tl-sel-look", onchange: () => applyLook() }, option("", t("tl.sel.mixed")), ...SCENE_LOOKS.map((look) => option(look, t(`pj.look.${look}`))));
  const lookNote = h("div", { class: "stack", role: "status", "data-testid": "pj-tl-sel-look-note" });
  const autoAgain = button("pj-tl-sel-auto", t("tl.sel.auto"), () => {
    if (state && selection) state.resetRange(selection.s, selection.e);
  });
  const clearSelection = button("pj-tl-sel-clear", t("tl.sel.clear"), () => select(null));
  const selectionHint = h("p", { class: "hint", "data-testid": "pj-tl-sel-hint" }, t(board ? "tl.sel.hint" : "tl.sel.hintAudio"));
  const field = (label: string, control: HTMLElement): HTMLElement => h("label", { class: "field" }, h("span", {}, label), control);
  const sceneControls = [field(t("tl.sel.source"), sourceSelect), field(t("tl.sel.layout"), layoutSelect), ...(withStudio ? [field(t("tl.sel.look"), lookSelect)] : []), autoAgain];
  const editor = h("div", { class: "etl-editor stack", hidden: true, "data-testid": "pj-tl-editor" }, h("div", { class: "row" }, h("strong", {}, t("tl.sel.title")), selRange), h("div", { class: "row" }, ...sceneControls, clearSelection), ...(withStudio ? [lookNote] : []));

  const toolbar = h(
    "div",
    { class: "row etl-toolbar", role: "toolbar", "aria-label": t("tl.title") },
    zoomOut,
    zoomIn,
    zoomFit,
    h("label", { class: "check etl-follow" }, follow, h("span", {}, t("tl.follow"))),
    state ? undoButton : null,
    state ? redoButton : null,
    state ? allAuto : null,
    state ? saveStatus : null,
    cutButton,
    keepButton,
    restoreButton,
    markHint,
    scrub,
    readout,
  );
  const body = h("div", { class: "etl-body" }, labels, scroller);
  const trimText = h("span", { "data-testid": "pj-tl-trim-text" });
  const trimRestore = button("pj-tl-trim-restore", t("tl.trim.restore"), () => restoreAutoTrim());
  const trimChange = button("pj-tl-trim-change", t("tl.trim.change"), () => changeAutoTrim());
  const trimBar = h("div", { class: "row etl-trim", role: "status", hidden: true, "data-testid": "pj-tl-trim" }, trimText, trimRestore, trimChange);
  const el = h("div", { class: "etl stack", "data-testid": "pj-tl" }, trimBar, toolbar, body);
  const inspector = h("div", { class: "etl-inspector stack", "data-testid": "pj-tl-inspector" }, editor);
  const help = h("div", { class: "etl-help stack" }, selectionHint, h("p", { class: "hint" }, t("tl.guide")));

  const xOf = (ms: number): number => msToPx(ms, pps);
  const msAtClient = (clientX: number): number => Math.min(durationMs, Math.max(0, pxToMs(clientX - content.getBoundingClientRect().left, pps)));
  const nameOf = (id: string): string => sourceById.get(id)?.name ?? id;

  function place(block: HTMLElement, span: Span): void {
    block.style.left = `${xOf(span.s)}px`;
    block.style.width = `${Math.max(1, xOf(span.e - span.s))}px`;
  }

  function paintWave(canvas: HTMLCanvasElement, peaks: Uint8Array | null, color: string, start: number, end: number): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const height = canvas.height / dpr;
    ctx.clearRect(0, 0, viewport, height);
    if (!peaks) return;
    const columns = windowColumns(peaks, start, end, viewport);
    ctx.fillStyle = color;
    const mid = height / 2;
    for (let x = 0; x < viewport; x++) {
      const amplitude = (columns[x] as number) / 255;
      const half = Math.max(0.5, amplitude * (mid - 1));
      ctx.fillRect(x, mid - half, 1, half * 2);
    }
  }

  function paintSound(canvas: HTMLCanvasElement, start: number, end: number): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const height = canvas.height / dpr;
    ctx.clearRect(0, 0, viewport, height);
    ctx.font = "600 11px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    for (const run of runs) {
      if (run.e < start) continue;
      if (run.s > end) break;
      const x = Math.max(0, xOf(run.s) - scroller.scrollLeft);
      const width = Math.max(1, xOf(run.e) - scroller.scrollLeft - x);
      const person = people[run.who] as ParticipantLanes;
      ctx.fillStyle = colorOf.get(person.participantId) ?? FALLBACK;
      ctx.fillRect(x, 2, width, height - 4);
      if (width > 56) {
        ctx.fillStyle = "#fff";
        ctx.fillText(person.name, x + 6, height / 2, width - 10);
      }
    }
  }

  function paintRuler(canvas: HTMLCanvasElement, start: number, end: number): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const height = canvas.height / dpr;
    ctx.clearRect(0, 0, viewport, height);
    const style = getComputedStyle(canvas);
    ctx.fillStyle = style.getPropertyValue("--muted").trim() || "#475569";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textBaseline = "top";
    const step = tickStepMs(pps);
    for (let at = Math.floor(start / step) * step; at <= end; at += step) {
      const x = Math.round(xOf(at) - scroller.scrollLeft);
      ctx.fillRect(x, height - 8, 1, 8);
      ctx.fillText(formatClock(at).replace(/\.0$/, ""), x + 3, 3);
    }
  }

  function paint(): void {
    frame = 0;
    if (disposed || viewport <= 0) return;
    const start = pxToMs(scroller.scrollLeft, pps);
    const end = start + pxToMs(viewport, pps);
    const dpr = window.devicePixelRatio || 1;
    for (const [row, canvas] of canvases) {
      const width = Math.round(viewport * dpr);
      if (canvas.width !== width) canvas.width = width;
      const height = Math.round(HEIGHT[row.kind] * dpr);
      if (canvas.height !== height) canvas.height = height;
      canvas.style.width = `${viewport}px`;
      if (row.kind === "ruler") paintRuler(canvas, start, end);
      else if (row.kind === "sound") paintSound(canvas, start, end);
      else {
        const index = people.findIndex((person) => audioRows.get(person.participantId) === row);
        paintWave(canvas, personPeaks[index] ?? null, row.color ?? FALLBACK, start, end);
      }
    }
  }

  function schedule(): void {
    if (frame === 0 && !disposed) frame = requestAnimationFrame(paint);
  }

  function renderSpans(): void {
    for (const { row, spans } of spanRows) {
      setChildren(
        row.lane,
        ...spans.map((span) => {
          const block = h("div", { class: "etl-span", "data-testid": `${row.testId}-span`, "data-start": String(Math.round(span.s)), "data-end": String(Math.round(span.e)) });
          block.style.setProperty("--etl-c", row.color ?? FALLBACK);
          place(block, span);
          return block;
        }),
      );
    }
  }

  const spanOf = (node: Element | null): Span | null => (node instanceof HTMLElement && node.dataset.start !== undefined ? { s: Number(node.dataset.start), e: Number(node.dataset.end) } : null);

  function renderRemoved(): void {
    overlay.querySelectorAll(".etl-removed").forEach((node) => node.remove());
    // prepended one by one, so the last range goes in first and the blocks end up in time order
    for (const range of [...removed].reverse()) {
      const block = h("div", {
        class: "etl-removed",
        title: t("tl.cut"),
        tabindex: 0,
        role: "button",
        "aria-label": t("tl.cut.block", { from: formatClock(range.s), to: formatClock(range.e) }),
        "data-testid": "pj-tl-removed",
        "data-start": String(range.s),
        "data-end": String(range.e),
        onkeydown: (event: Event) => {
          const key = (event as KeyboardEvent).key;
          if (key !== "Enter" && key !== " " && key !== "Delete" && key !== "Backspace") return;
          event.preventDefault();
          event.stopPropagation();
          restoreRanges(range);
          scroller.focus();
        },
      });
      for (const edge of ["s", "e"] as const) block.append(cutHandle(block, range, edge));
      place(block, range);
      overlay.prepend(block);
    }
    syncTrim();
  }

  /** One edge of a removed block: dragging it moves the edge (snapped to a word edge when there is a transcript); one undo step per drag. */
  function cutHandle(block: HTMLElement, range: Span, edge: "s" | "e"): HTMLElement {
    const handle = h("div", { class: `etl-handle etl-handle-${edge}`, "aria-hidden": "true", "data-testid": `pj-tl-handle-${edge}` });
    let dragging = false;
    const edlAt = (clientX: number) => {
      const reach = pxToMs(SNAP_PX, pps);
      const cut: CutSnaps | undefined = snaps ? { ...snaps, reach } : undefined;
      return resizeCut(stg.edit.edl, range, edge, msAtClient(clientX), durationMs, cut);
    };
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();
      dragging = true;
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener("pointermove", (event) => {
      if (!dragging) return;
      const shown = removedAt(edlAt(event.clientX).removed, edge === "s" ? range.e : range.s);
      if (shown) place(block, shown);
    });
    handle.addEventListener("pointerup", (event) => {
      if (!dragging) return;
      dragging = false;
      event.stopPropagation();
      stg.edit.apply(edlAt(event.clientX));
      renderRemoved();
    });
    handle.addEventListener("pointercancel", () => {
      dragging = false;
      renderRemoved();
    });
    return handle;
  }

  // ---- cutting: the same cut list as the transcript (`stg.edit`), so it works without a transcript ---------------------------

  /** The playhead leaves a stretch that was just cut out (the player would jump over it anyway). */
  function leave(range: Span): void {
    const now = stg.audio.currentTime * 1000;
    if (now >= range.s && now < range.e) stg.seek(range.e);
  }

  function cutRange(range: Span): void {
    stg.edit.apply(removeRange(stg.edit.edl, range, durationMs));
    leave(range);
    clearMarks();
    select(null);
  }

  function cutSelection(): void {
    if (selection) cutRange(selection);
  }

  function keepSelection(): void {
    if (!selection) return;
    const keep = selection;
    stg.edit.apply(keepOnly([keep], durationMs));
    stg.seek(keep.s);
    clearMarks();
    select(null);
  }

  /** Puts back what was cut inside `range`. */
  function restoreRanges(range: Span): void {
    stg.edit.apply(restoreRange(stg.edit.edl, range));
  }

  function restoreSelection(): void {
    if (selection) restoreRanges(selection);
  }

  const cutsTouch = (range: Span): boolean => removed.some((cut) => cut.s < range.e && cut.e > range.s);
  const fullyCut = (range: Span): boolean => removed.some((cut) => cut.s <= range.s && cut.e >= range.e);

  /** The banner of the automatic trim: what was cut from the start by itself and a way back. It goes when that cut no longer starts at 0. */
  function syncTrim(): void {
    const first = removed[0];
    const shown = stg.edit.autoTrim !== undefined && first !== undefined && first.s === 0;
    trimBar.hidden = !shown;
    if (shown && first) trimText.textContent = t("tl.trim.leadIn", { length: formatClock(first.e).replace(/\.0$/, "") });
  }

  function restoreAutoTrim(): void {
    const first = removed[0];
    if (first && first.s === 0) restoreRanges(first);
  }

  /** "Change": selects the cut and scrolls to its end, where its handle is. */
  function changeAutoTrim(): void {
    const first = removed[0];
    if (!first || first.s !== 0) return;
    select({ s: first.s, e: first.e });
    reveal(first.e, true);
    overlay.querySelector<HTMLElement>(".etl-removed")?.focus();
  }

  function clearMarks(): void {
    markIn = null;
    markOut = null;
    syncMarks();
  }

  function syncMarks(): void {
    const note = markOut !== null && markIn === null ? t("tl.mark.out", { at: formatClock(markOut) }) : markIn !== null && markOut === null ? t("tl.mark.in", { at: formatClock(markIn) }) : "";
    markHint.hidden = note === "";
    markHint.textContent = note;
  }

  /** I and O mark the start and the end of a stretch at the playhead; with both set (end after start) the stretch is selected. */
  function mark(which: "in" | "out"): void {
    const now = Math.round(stg.audio.currentTime * 1000);
    if (which === "in") markIn = now;
    else markOut = now;
    if (markIn !== null && markOut !== null) {
      const picked = dragRange(Math.min(markIn, markOut), Math.max(markIn, markOut), durationMs);
      if (picked && markOut > markIn) {
        select(picked);
        clearMarks();
        return;
      }
      // the end came before the start: keep the one just set and wait for the other
      if (which === "in") markOut = null;
      else markIn = null;
    }
    syncMarks();
  }

  const isManual = (scene: Scene): boolean => (state ? touchesOverride(state.plan.overrides, scene) : false);

  function renderScenes(): void {
    if (!pictureRow || !state) return;
    const blocks = state.scenes.map((scene) => {
      const main = scene.sources[0] ?? "";
      const names = scene.sources.map(nameOf);
      const sub = [t(`pj.lay.layout.${scene.layout}`), ...(scene.layout === "solo" ? [] : names.slice(1)), ...(withStudio && scene.look !== undefined ? [t(`pj.look.${scene.look}`)] : [])].join(" · ");
      const owner = sourceOwner(project, main);
      const manual = isManual(scene);
      const block = h(
        "div",
        {
          class: `etl-scene${manual ? " manual" : ""}${sourceById.get(main)?.kind === "screen" ? " screen" : ""}`,
          title: `${names.join(", ")} · ${t(`pj.lay.layout.${scene.layout}`)}${manual ? ` · ${t("tl.manual")}` : ""}`,
          "data-testid": "pj-tl-scene",
          "data-start": String(scene.s),
          "data-end": String(scene.e),
          "data-main": main,
          "data-layout": scene.layout,
          "data-look": scene.look ?? "",
          "data-state": manual ? "manual" : "auto",
        },
        h("span", { class: "etl-scene-text" }, h("span", { class: "etl-scene-name" }, nameOf(main)), h("span", { class: "etl-scene-sub" }, sub)),
        manual ? h("span", { class: "etl-scene-mark", "aria-hidden": "true" }, "●") : null,
      );
      block.style.setProperty("--etl-c", (owner ? colorOf.get(owner) : undefined) ?? FALLBACK);
      place(block, scene);
      return block;
    });
    setChildren(pictureRow.lane, ...blocks);
    pictureRow.lane.dataset.scenes = String(blocks.length);
  }

  /**
   * The lead sentence takes the empty stretch before the lane's first recording and is hidden when that is too small to hold it (it wraps on the
   * tall sound lane). It sits in the overlay above the lane, so the hatching of a cut lead-in does not run through the letters; it takes no pointer events.
   */
  function placeLeads(): void {
    for (const { row, el, ms } of leads) {
      if (el.parentElement !== overlay) overlay.append(el);
      el.style.top = `${row.lane.offsetTop + 1}px`;
      el.style.height = `${HEIGHT[row.kind] - 1}px`;
      el.style.width = `${xOf(ms)}px`;
      el.dataset.fit = el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight ? "no" : "yes";
    }
  }

  function layoutAll(): void {
    content.style.width = `${xOf(durationMs)}px`;
    content.dataset.pps = pps.toFixed(3);
    renderSpans();
    placeLeads();
    renderRemoved();
    renderScenes();
    renderSelection();
    movePlayhead(stg.audio.currentTime * 1000);
    schedule();
  }

  function renderSelection(): void {
    selectionBox.hidden = selection === null;
    if (!selection) return;
    place(selectionBox, selection);
    selectionBox.dataset.start = String(selection.s);
    selectionBox.dataset.end = String(selection.e);
  }

  function syncCutControls(): void {
    cutButton.disabled = selection === null || fullyCut(selection);
    keepButton.disabled = selection === null;
    restoreButton.disabled = selection === null || !cutsTouch(selection);
  }

  function syncEditor(): void {
    const open = selection !== null;
    editor.hidden = !open;
    selectionHint.hidden = open;
    syncCutControls();
    if (!open || !selection) return;
    selRange.textContent = t("tl.sel.range", { from: formatClock(selection.s), to: formatClock(selection.e), length: formatSeconds(selection.e - selection.s) });
    const inside = state ? scenesIn(state.scenes, selection) : [];
    const editable = state !== null && inside.length > 0;
    sourceSelect.value = commonOf(inside, (scene) => scene.sources[0] ?? "") ?? "";
    layoutSelect.value = commonOf<LayoutId>(inside, (scene) => scene.layout) ?? "";
    sourceSelect.disabled = !editable;
    layoutSelect.disabled = !editable;
    lookSelect.value = commonOf<string>(inside, (scene) => scene.look ?? "") ?? "";
    lookSelect.disabled = !editable;
    if (withStudio) setChildren(lookNote, ...lookNoticeLines(project, inside, selection).map((line) => h("p", { class: "hint" }, line)));
    autoAgain.disabled = !state || !selection || !touchesOverride(state.plan.overrides, selection);
    for (const control of sceneControls) control.hidden = state === null;
  }

  function syncState(): void {
    if (!state) return;
    if (state.plan !== seenPlan) {
      seenPlan = state.plan;
      lastEdit = "scene";
    }
    undoButton.disabled = !state.canUndo;
    redoButton.disabled = !state.canRedo;
    allAuto.disabled = state.plan.overrides.length === 0;
    saveStatus.setAttribute("data-status", state.status);
    saveStatus.textContent = t(`pj.ed.save.${state.status}`);
    saveStatus.className = `pill pill-${state.status === "saved" ? "ok" : state.status === "error" ? "failed" : "pending"}`;
    renderScenes();
    syncEditor();
  }

  function select(next: Span | null): void {
    selection = next;
    renderSelection();
    syncEditor();
  }

  function applySource(): void {
    if (!state || !selection || sourceSelect.value === "") return;
    state.addOverride(sourceOverride(state.scenes, selection, sourceSelect.value));
  }

  function applyLook(): void {
    if (!state || !selection || lookSelect.value === "") return;
    state.addOverride({ s: selection.s, e: selection.e, look: lookSelect.value as SceneLook });
  }

  function applyLayout(): void {
    if (!state || !selection || layoutSelect.value === "") return;
    state.addOverride(layoutOverride(selection, layoutSelect.value as LayoutId));
  }

  function movePlayhead(ms: number): void {
    playhead.style.transform = `translateX(${xOf(ms)}px)`;
    playhead.dataset.ms = String(Math.round(ms));
    readout.textContent = `${formatClock(ms)} / ${formatClock(durationMs)}`;
    if (document.activeElement !== scrub || stg.audio.paused === false) scrub.value = String(Math.round(ms));
    scrub.setAttribute("aria-valuetext", formatClock(ms));
  }

  function reveal(ms: number, always: boolean): void {
    if (viewport <= 0) return;
    const x = xOf(ms);
    const margin = viewport * FOLLOW_MARGIN;
    if (x >= scroller.scrollLeft + margin && x <= scroller.scrollLeft + viewport - margin) return;
    if (!always && !stg.follow.enabled) return;
    scroller.scrollLeft = Math.max(0, x - viewport * FOLLOW_LANDING);
  }

  function setZoom(next: number, anchorMs: number, anchorX = viewport / 2): void {
    const clamped = clampZoom(next, durationMs, viewport);
    if (clamped === pps && content.style.width !== "") return;
    pps = clamped;
    layoutAll();
    scroller.scrollLeft = Math.max(0, xOf(anchorMs) - anchorX);
    schedule();
  }

  function zoomBy(factor: number): void {
    const ms = stg.audio.currentTime * 1000;
    const x = xOf(ms) - scroller.scrollLeft;
    setZoom(pps * factor, ms, x >= 0 && x <= viewport ? x : viewport / 2);
  }

  const stopTick = stg.onTick((ms) => {
    movePlayhead(ms);
    if (!stg.audio.paused) reveal(ms, false);
  });
  const stopSeek = stg.onSeek((ms) => reveal(ms, true));
  const stopEdit = stg.edit.subscribe(() => {
    // the save status changes also notify: only a new cut list redraws the blocks (a redraw would drop a handle that is being dragged)
    if (stg.edit.edl === seenEdl) return;
    seenEdl = stg.edit.edl;
    lastEdit = "cut";
    removed = stg.edit.edl.removed;
    renderRemoved();
    syncEditor();
  });
  const stopState = state?.subscribe(syncState);

  // ---- the context menu -------------------------------------------------------------------------------------------------

  /** The owner's picture for a "show this person here": a camera, else a name card; for a screen lane a screen. */
  function sourceOfPerson(participantId: string, kind: LaneKind): string | null {
    const mine = (board?.sources ?? []).filter((source) => sourceOwner(project, source.id) === participantId);
    const wanted = kind === "screen" ? mine.filter((source) => source.kind === "screen") : mine.filter((source) => source.kind !== "screen");
    return wanted.find((source) => source.kind === "camera")?.id ?? wanted[0]?.id ?? null;
  }

  function sceneEntries(range: Span | null): MenuEntry[] {
    if (!state || !board) return [];
    const inside = range ? scenesIn(state.scenes, range) : [];
    const currentSource = commonOf(inside, (scene) => scene.sources[0] ?? "");
    const currentLayout = commonOf<LayoutId>(inside, (scene) => scene.layout);
    const none = range === null || inside.length === 0;
    return [
      {
        label: t("tl.menu.showSource"),
        disabled: none,
        testId: "ctx-source",
        items: board.sources.map((source) => ({ label: source.name, checked: currentSource === source.id, onSelect: () => range && state.addOverride(sourceOverride(state.scenes, range, source.id)) })),
      },
      {
        label: t("tl.menu.layout"),
        disabled: none,
        testId: "ctx-layout",
        items: LAYOUT_IDS.map((id) => ({ label: t(`pj.lay.layout.${id}`), checked: currentLayout === id, onSelect: () => range && state.addOverride(layoutOverride(range, id)) })),
      },
      ...(withStudio
        ? [
            {
              label: t("tl.menu.look"),
              disabled: none,
              testId: "ctx-look",
              items: SCENE_LOOKS.map((look) => ({ label: t(`pj.look.${look}`), checked: commonOf<string>(inside, (scene) => scene.look ?? "") === look, onSelect: () => range && state.addOverride({ s: range.s, e: range.e, look }) })),
            },
          ]
        : []),
      { label: t("tl.menu.properties"), disabled: none, testId: "ctx-properties", onSelect: () => sourceSelect.focus() },
    ];
  }

  function menuEntries(ms: number, row: Row | null, hit: Span | null): MenuEntry[] {
    if (hit) {
      return [
        { label: t("tl.menu.restore"), testId: "ctx-restore", onSelect: () => restoreRanges(hit) },
        {
          label: t("tl.menu.restoreSelect"),
          testId: "ctx-restore-select",
          onSelect: () => {
            restoreRanges(hit);
            select({ s: hit.s, e: hit.e });
          },
        },
      ];
    }
    const lane = row?.kind ?? "";
    const range = selection;
    const entries: MenuEntry[] = [];
    if (lane === "picture") entries.push(...sceneEntries(range), "separator");
    if (state && (lane === "picture" || lane === "ruler" || lane === "")) entries.push({ label: t("tl.menu.split"), shortcut: "Ctrl+B", disabled: state.scenes.length === 0, testId: "ctx-split", onSelect: () => state.split(ms) });
    if (state && row?.owner && (lane === "audio" || lane === "camera" || lane === "screen")) {
      const owner = row.owner;
      const source = sourceOfPerson(owner, lane);
      entries.push({ label: t("tl.menu.showPerson"), disabled: range === null || source === null || scenesIn(state.scenes, range ?? { s: 0, e: 0 }).length === 0, testId: "ctx-person", onSelect: () => range && source && state.addOverride(sourceOverride(state.scenes, range, source)) });
    }
    if (state && lane === "picture") entries.push({ label: t("tl.menu.reset"), disabled: range === null || !(touchesOverride(state.plan.overrides, range) || state.plan.splits.some((at) => at > range.s && at < range.e)), testId: "ctx-reset", onSelect: () => range && state.resetRange(range.s, range.e) });
    if (entries.length > 0 && entries[entries.length - 1] !== "separator") entries.push("separator");
    entries.push(
      { label: lane === "picture" ? t("tl.menu.cutScene") : t("tl.menu.cutSelection"), shortcut: "Del", disabled: range === null || fullyCut(range), testId: "ctx-cut", onSelect: () => cutSelection() },
      { label: t("tl.menu.keepSelection"), disabled: range === null, testId: "ctx-keep", onSelect: () => keepSelection() },
    );
    entries.push("separator", { label: t("tl.menu.zoomSelection"), disabled: range === null, testId: "ctx-zoom-selection", onSelect: () => range && zoomTo(range) }, { label: t("tl.menu.zoomFit"), testId: "ctx-zoom-fit", onSelect: () => setZoom(fitPxPerSec(durationMs, viewport), stg.audio.currentTime * 1000) });
    return entries;
  }

  function zoomTo(range: Span): void {
    const length = Math.max(range.e - range.s, MIN_SELECTION_MS * 4);
    setZoom(fitPxPerSec(length * 1.2, viewport), range.s);
  }

  /** Opens the menu for what is under a point (or, from the keyboard, under the playhead): a scene is selected first when it is not in the selection. */
  function openContext(clientX: number, clientY: number, target: Element | null, ms: number, fromPointer = false): void {
    // a menu opened by a press (Ctrl+click, long press) is followed by the browser's own contextmenu event: that one must not open it again
    if (fromPointer) lastMenuAt = performance.now();
    const hit = spanOf(target?.closest(".etl-removed") ?? null);
    const laneEl = target?.closest<HTMLElement>("[data-lane]") ?? null;
    const row = laneEl ? (rows.find((candidate) => candidate.lane === laneEl) ?? null) : null;
    const inSelection = selection !== null && ms >= selection.s && ms <= selection.e;
    if (!hit && row?.kind === "picture" && state && !inSelection) {
      const scene = sceneRange(state.scenes, ms);
      if (scene) select(scene);
    }
    openMenu({ at: { x: clientX, y: clientY }, entries: menuEntries(ms, row, hit), label: t("tl.menu.title"), returnFocus: scroller });
  }

  content.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (performance.now() - lastMenuAt < MENU_DEBOUNCE_MS) return;
    down = null;
    openContext(event.clientX, event.clientY, event.target as Element, msAtClient(event.clientX));
  });

  // ---- pointer: click, drag a selection, long press (touch) and Ctrl+click (macOS) --------------------------------------------

  let down: { ms: number; x: number; lane: string; moved: boolean; cut: Span | null; press: number | undefined } | null = null;
  content.addEventListener("pointerdown", (event) => {
    if (isMacSecondaryClick(event, mac)) {
      event.preventDefault();
      down = null;
      openContext(event.clientX, event.clientY, event.target as Element, msAtClient(event.clientX), true);
      return;
    }
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    const gesture = { ms: msAtClient(event.clientX), x: event.clientX, lane: target.closest<HTMLElement>("[data-lane]")?.dataset.lane ?? "", moved: false, cut: spanOf(target.closest(".etl-removed")), press: undefined as number | undefined };
    down = gesture;
    content.setPointerCapture(event.pointerId);
    if (event.pointerType === "touch") {
      const point = { x: event.clientX, y: event.clientY };
      gesture.press = window.setTimeout(() => {
        if (down !== gesture || gesture.moved) return;
        down = null;
        openContext(point.x, point.y, target, gesture.ms, true);
      }, LONG_PRESS_MS);
    }
  });
  content.addEventListener("pointermove", (event) => {
    if (!down) return;
    if (!down.moved && Math.abs(event.clientX - down.x) > DRAG_PX) {
      down.moved = true;
      clearTimeout(down.press);
    }
    if (down.moved) {
      selection = dragRange(down.ms, msAtClient(event.clientX), durationMs);
      renderSelection();
    }
  });
  const finish = (event: PointerEvent): void => {
    const gesture = down;
    down = null;
    if (!gesture) return;
    clearTimeout(gesture.press);
    if (gesture.moved) {
      select(dragRange(gesture.ms, msAtClient(event.clientX), durationMs));
      return;
    }
    // a click on a cut stretch selects it (the player would only jump over it); anywhere else it moves the playhead
    if (gesture.cut) {
      select(gesture.cut);
      return;
    }
    stg.seek(gesture.ms);
    if (gesture.lane === "picture" && state) select(sceneRange(state.scenes, gesture.ms));
  };
  content.addEventListener("pointerup", finish);
  content.addEventListener("pointercancel", () => {
    if (down) clearTimeout(down.press);
    down = null;
    renderSelection();
  });

  scroller.addEventListener("scroll", schedule);
  scroller.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = scroller.getBoundingClientRect();
      const x = event.clientX - rect.left;
      setZoom(pps * (event.deltaY < 0 ? WHEEL_ZOOM : 1 / WHEEL_ZOOM), pxToMs(scroller.scrollLeft + x, pps), x);
    },
    { passive: false },
  );
  scroller.addEventListener("keydown", (event) => {
    const now = stg.audio.currentTime * 1000;
    const step = event.shiftKey ? KEY_STEP_BIG_MS : KEY_STEP_MS;
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
    const history = state && lastEdit === "scene" ? historyKey(event) : null;
    if (history && (history === "undo" ? state?.canUndo : state?.canRedo)) {
      // Ctrl/Cmd+Z on the lanes undoes the last thing done here: a scene change, else the cut (the page-wide handler)
      if (history === "undo") state?.undo();
      else state?.redo();
      event.stopPropagation();
    } else if ((event.key === "Delete" || event.key === "Backspace") && plain) cutSelection();
    else if ((event.key === "i" || event.key === "I") && plain) mark("in");
    else if ((event.key === "o" || event.key === "O") && plain) mark("out");
    else if ((event.key === "b" || event.key === "B") && (event.ctrlKey || event.metaKey) && !event.altKey) state?.split(now);
    else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      const box = playhead.getBoundingClientRect();
      const at = scroller.getBoundingClientRect();
      openContext(box.left, at.top + HEIGHT.ruler, pictureRow?.lane ?? content, now);
    } else if (event.key === "ArrowRight") stg.seek(Math.min(durationMs, now + step));
    else if (event.key === "ArrowLeft") stg.seek(Math.max(0, now - step));
    else if (event.key === "Home") stg.seek(0);
    else if (event.key === "End") stg.seek(durationMs);
    else if (event.key === "Escape") select(null);
    else if (event.key === "+" || event.key === "=") zoomBy(BUTTON_ZOOM);
    else if (event.key === "-") zoomBy(1 / BUTTON_ZOOM);
    else return;
    event.preventDefault();
  });

  const observer = new ResizeObserver(() => {
    const width = scroller.clientWidth;
    if (width <= 0 || width === viewport) return;
    const first = viewport === 0;
    viewport = width;
    setZoom(first ? fitPxPerSec(durationMs, width) : pps, stg.audio.currentTime * 1000);
  });
  observer.observe(scroller);

  void Promise.allSettled(
    people.map(async (person) => {
      const tracks = await Promise.all(person.audio.map(async (file) => new Int8Array((await api.peaks(file)).buffer)));
      return combineLevels(tracks);
    }),
  ).then((results) => {
    if (disposed) return;
    const found = results.map((result) => (result.status === "fulfilled" ? result.value : null));
    const loaded = found.map((levels) => levels ?? new Int8Array(0));
    const boosts = boostsDb(loaded);
    const lifted = loaded.map((levels, index) => boostLevels(levels, boosts[index] ?? 0));
    personPeaks = found.map((levels, index) => (levels ? levelBars(lifted[index] as Int8Array) : null));
    runs = soundRuns(lifted, durationMs);
    soundRow.lane.dataset.speakers = [...new Set(runs.map((run) => (people[run.who] as ParticipantLanes).name))].join("|");
    soundRow.lane.dataset.runs = String(runs.length);
    for (const [id, row] of audioRows) row.lane.dataset.loaded = String(personPeaks[people.findIndex((person) => person.participantId === id)] !== null);
    schedule();
  });

  removed = stg.edit.edl.removed;
  seenEdl = stg.edit.edl;
  seenPlan = state?.plan ?? null;
  layoutAll();
  syncState();
  syncEditor();

  return {
    el,
    inspector,
    help,
    setWords(words) {
      snaps = words.length === 0 ? null : { starts: words.map((word) => word.s).sort((a, b) => a - b), ends: words.map((word) => word.e).sort((a, b) => a - b) };
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      stopTick();
      stopSeek();
      stopEdit();
      stopState?.();
      clearTimeout(down?.press);
      el.replaceChildren();
      inspector.replaceChildren();
      help.replaceChildren();
    },
  };
}

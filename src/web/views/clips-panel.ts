import { adjustClip, clipLengthMs, clipSegments, REASON_TEXT, type ClipProject, type ClipSuggestion } from "../../shared/clips.js";
import { cleanHookText, END_LINE_MAX, hookTextOf, styleOf, type ShortStyle } from "../../shared/effects.js";
import { presetById } from "../../shared/presets.js";
import type { JobRecord } from "../../shared/project.js";
import { estimateConformMs } from "../../shared/render-estimate.js";
import type { OutdatedReason, ProposalList, ProposalsView } from "../../shared/shorts-proposals.js";
import type { ShortsRun } from "../../shared/shorts-run.js";
import type { TranscriptFile } from "../../shared/transcript.js";
import { ApiError } from "../lib/api.js";
import { h, placeChildren, setChildren } from "../lib/dom.js";
import { freshHref } from "../lib/fresh-href.js";
import type { ClipsFile, ExportRecord, ProjectApi, ProjectState } from "../lib/project-api.js";
import { countsOf, FILTERS, inFilter, moveEdge, normalizeStyle, pluralForm, requestOfProposal, requestOfSaved, withFragments, without, type Filter } from "../lib/shorts-board.js";
import type { OpenFile, OpenShort } from "../lib/shorts-open.js";
import { ACTIVE_JOB, AUDIO_CLIP_PRESET, CLIP_PRESET, DEFAULT_CAPTIONS, downloadName, estimateMsOf, isVideoShort, renderable, renderParamsOf, shortView, srtOf, type RenderContext, type ShortView } from "../lib/shorts-model.js";
import { aboutClock, encodePercent, etaWords, renderStage, stageWords } from "../lib/shorts-time.js";
import { formatClock } from "../lib/time.js";
import { getLang, t, type MessageKey } from "../i18n/index.js";
import { failureBanner, progressBar, stageLabel } from "./job-status.js";
import { banner } from "./layout.js";
import { barOf, shortCard, type BarHandle, type CardData, type CardHandle } from "./short-card.js";
import { fragmentsWord, proposalBody, savedBody, savedBodySignature, shortFoot, type Drafts, type FootData } from "./short-editor.js";
import { showToast, type ToastHandle } from "./toast.js";

/** The failure classes of the full edit that have their own sentence (`JobRecord.reason`); any other falls back to the general one. */
const STUDIO_FAILURES = ["worker_absent", "worker_died", "worker_busy", "timeout", "invalid_handoff", "render_failed", "no_output", "too_many_segments", "everything_removed", "media_failed", "clip_not_found", "no_picture", "no_audio", "not_configured"];

/** How often the page asks the server for the progress of a run of "Suggest shorts". */
const RUN_POLL_MS = 1200;
/** How long the person can undo a discard or a removal. */
const UNDO_MS = 10_000;
/** A hook or a name the person types is saved this long after the last key. */
const TYPING_SAVE_MS = 700;

/** The reason class of a model that gave no usable answer, as a sentence. */
function llmReason(failure: string): string {
  const http = /^http_(\d+)$/.exec(failure);
  if (http?.[1] === "401" || http?.[1] === "403") return t("pj.cl.llm.reason.auth");
  if (http?.[1]) return t("pj.cl.llm.reason.http", { code: http[1] });
  if (failure === "timeout") return t("pj.cl.llm.reason.timeout");
  if (failure === "network") return t("pj.cl.llm.reason.network");
  if (failure === "not_json" || failure === "bad_shape") return t("pj.cl.llm.reason.bad");
  if (failure === "no_valid_shorts") return t("pj.cl.llm.reason.nothing");
  return t("pj.cl.llm.reason.other", { code: failure });
}

export interface ClipsPanelHooks {
  /** Runs a call that changes the project: shows its error and refreshes the page's state. */
  run: (action: () => Promise<unknown>) => Promise<void>;
  /** Writes the transcript from this step: the recordings first when they are not ready, as the button of the first step does. */
  transcribe: () => void;
  /** The language of the conversation, as the page's one choice for it (the same one the first step shows). */
  languageField: (testId: string) => HTMLElement;
  /** Starts the preparation of the preview files again (the server rebuilds the playback copies of the recordings). */
  prepare: () => void;
  /** Scrolls the transcript column to a moment (the "Show in the transcript" link of a fragment). */
  revealInTranscript?: (ms: number) => void;
}

export interface ClipsPanel {
  el: HTMLElement;
  /** The page's latest state: the render jobs, the transcript status and whether the media are there. */
  update(state: ProjectState): void;
  /** Looks at the server's proposals and exports again (the Shorts step was opened): a list made for an older transcript or episode edit has been replaced by then. */
  refresh(): void;
  dispose(): void;
  /** Tells the preview and transcript columns about the short that is open: at once, and on every change of the short, its state or its file. Returns the way to stop listening. */
  onOpen(listener: (open: OpenShort | null) => void): () => void;
  /** The name of an approved short, also of one that was removed since (the jobs list names its render jobs). */
  nameOf(id: string): string | undefined;
}

/** The newest full edit (the studio render) of a clip. */
const studioJob = (jobs: JobRecord[], id: string): JobRecord | undefined => jobs.filter((job) => job.kind === "short-studio-render" && job.params.clip === id).sort((a, b) => b.createdAtMs - a.createdAtMs)[0];

/** A price in USD for the page's language: two decimals, "<0.01" for less than a cent. */
function usd(amount: number): string {
  return amount < 0.005 ? t("pj.cl.model.cheap") : new Intl.NumberFormat(getLang(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
}

/** The short that was open in each project, kept for the session: coming back to the step (or the page being drawn again) opens it again. */
const openMemory = new Map<string, string>();

/** One proposal as the page shows it: which list it is from, the id the server knows it by (an edit of its range changes `clip.id`), and whether the episode edit since the model made it cuts into it. */
interface Entry {
  clip: ClipSuggestion;
  list: ProposalList;
  outdated: OutdatedReason | null;
  serverId: string;
}

/** A proposal or an approved short, as the list and the editor draw it. */
interface Item {
  kind: "proposal" | "saved";
  id: string;
  clip: ClipProject;
  entry?: Entry;
  view?: ShortView;
  state: CardData["state"];
}

/** A discard that waits for its "Undo": the server hears of it when the message is gone. */
interface PendingDiscard {
  entry: Entry;
  index: number;
  toast: ToastHandle;
  undone: boolean;
}

/**
 * The shorts board, the middle column of the Shorts step: the list of proposals and approved shorts (one state each), and the editor of the one that is open.
 * The proposals are the server's: they stay across refreshes, a discard persists (after its "Undo" time), and a list made for an older transcript or episode edit is
 * replaced before it is shown. The board tells the preview column and the transcript column about the open short (`onOpen`); the range is moved from the transcript.
 */
export function clipsPanel(api: ProjectApi, hooks: ClipsPanelHooks): ClipsPanel {
  let state: ProjectState | null = null;
  let transcript: TranscriptFile | null = null;
  let transcriptWordsStamp: string | null = null;
  let saved: ClipsFile = { schemaVersion: 1, rev: 0, updatedAtMs: 0, clips: [] };
  let savedLoaded = false;
  let exports: ExportRecord[] = [];
  let exportsLoaded = false;
  /** The exports are being read again after a render finished: a short whose file is not on the list yet is not "deleted". */
  let exportsPending = false;
  let exportsSeq = 0;
  let exportsRetry: number | undefined;
  let lastRenderSignature: string | null = null;
  const lastViews = new Map<string, ShortView>();
  let ruleEntries: Entry[] = [];
  let modelEntries: Entry[] = [];
  const entries = (): Entry[] => [...ruleEntries, ...modelEntries];
  /** The newest run of "Suggest shorts" the server told us about: it is the server's, so it survives a refresh of the page. */
  let run: ShortsRun | null = null;
  /** What the server keeps as the proposals (null: not asked yet). */
  let view: ProposalsView | null = null;
  let proposalsLoaded = false;
  /** Identity of each stored list that is on the page (its cards are edited here: moved points, discarded cards); a list that is new to the page replaces its cards, the other list is left as it is. */
  const shownList: Record<ProposalList, string | null> = { rule: null, model: null };
  /** The newest run whose end was already taken into account. */
  let handledRunId: string | null = null;
  /** Orders the looks at the server's proposals: an answer that is not the newest is dropped. */
  let proposalsSeq = 0;
  let transcriptSeq = 0;
  /** The click is on its way to the server, before the run exists. */
  let starting = false;
  /** Why the click or the last look at the server's run failed (no run to blame). */
  let requestError: string | null = null;
  let pollTimer: number | undefined;
  let initialised = false;
  let lastTranscriptStamp: string | null = null;
  let disposed = false;
  let leaving = false;
  /** Saves of the approved list one after the other: each builds its new list from what the server answered to the one before, so quick changes do not collide on the revision. */
  let saving: Promise<unknown> = Promise.resolve();
  let filter: Filter = "all";
  let openId: string | null = openMemory.get(api.sid) ?? null;
  let autoOpened = false;
  let ticker: number | undefined;
  /** The names of the approved shorts, kept after one is removed: its render jobs are still named in the jobs list. */
  const knownNames = new Map<string, string>();
  const pendingDiscards = new Map<string, PendingDiscard>();
  const pendingEdits = new Map<string, { timer: number; run: () => void }>();
  const drafts = new Map<string, Drafts>();
  /** The "Customize" folds the person opened: the editor is drawn again when its short changes, and the fold stays as they left it. */
  const openFolds = new Set<string>();
  const openListeners = new Set<(open: OpenShort | null) => void>();
  let lastOpen: OpenShort | null = null;
  let lastOpenSignature = "";

  // ---- the parts of the page --------------------------------------------------------------------------------------------------------
  const suggestButton = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-suggest", onclick: () => suggest(false) }, t("pj.cl.suggest"));
  // the one place the paid model is reached from: it names its price before the click, and a click is one request
  const modelButton = h("button", { type: "button", class: "btn", "data-testid": "pj-cl-model-ask", onclick: () => suggest(true) }, t("pj.cl.model.ask"));
  const modelInfo = h("div", { class: "stack", "data-testid": "pj-cl-model-info" });
  const modelHost = h("div", { class: "stack clip-model", "data-testid": "pj-cl-model" }, h("p", { class: "hint" }, t("sb.more.lead")), h("div", { class: "row" }, modelButton), modelInfo);
  const moreMenu = h("details", { class: "sb-more", "data-testid": "pj-cl-more", hidden: true }, h("summary", { class: "btn btn-small" }, `${t("sb.more")} ▾`), h("div", { class: "sb-more-pop" }, modelHost));
  const transcribeButton = h("button", { type: "button", class: "btn btn-primary", "data-testid": "pj-cl-transcribe", onclick: () => hooks.transcribe() }, t("pj.cl.transcribe"));
  const transcribeStatus = h("div", { class: "stack", "data-testid": "pj-cl-tr-status" });
  const langHost = h("div", {}, hooks.languageField("pj-cl-tr-lang"));
  const needTranscript = h(
    "div",
    { class: "stack", "data-testid": "pj-cl-need-transcript", hidden: true },
    h("p", { class: "ws-guide" }, t("pj.cl.needTranscript")),
    h("div", { class: "row" }, langHost, transcribeButton),
    transcribeStatus,
  );
  const recovery = h("section", { class: "sb-recover", "data-testid": "pj-cl-recovery", hidden: true });
  const notesHost = h("div", { class: "stack sb-notes", "data-testid": "sb-notes" });
  const conflictHost = h("div");
  const filterButtons = new Map<Filter, { button: HTMLButtonElement; count: HTMLElement }>();
  for (const id of FILTERS) {
    const count = h("b", {});
    const button = h("button", { type: "button", "aria-pressed": String(id === filter), "data-testid": `pj-cl-filter-${id}`, onclick: () => setFilter(id) }, t(`sb.filter.${id}` as MessageKey), count);
    filterButtons.set(id, { button, count });
  }
  const renderAllButton = h("button", { type: "button", class: "btn btn-primary btn-small", "data-testid": "pj-cl-render-all", hidden: true, onclick: () => renderAll() });
  const reviewText = h("span", { "data-testid": "pj-cl-review-text" });
  const reviewBar = h("div", { class: "sb-review", "data-testid": "pj-cl-review" }, reviewText, h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-review-go", onclick: () => reviewNext() }, t("sb.review.go")));
  const emptyNote = h("p", { class: "hint", "data-testid": "pj-cl-none" });
  const rail = h("div", { class: "sb-rail", "data-testid": "pj-cl-list" });
  const cardHandles = new Map<string, CardHandle>();
  const edBody = h("div", { class: "sb-ed-scroll", "data-testid": "pj-cl-editor-body" });
  const emptyEditor = h("div", { class: "sb-ed-empty", "data-testid": "pj-cl-editor-empty" }, h("b", {}, t("sb.ed.empty.title")), h("p", { class: "hint" }, t("sb.ed.empty.body")));
  const foot = shortFoot({
    render: () => (openId ? renderOne(openId) : undefined),
    cancel: (job) => cancelJob(job),
    keep: () => {
      const entry = openId ? findEntry(openId) : undefined;
      if (entry) approve(entry);
    },
    discard: () => {
      const entry = openId ? findEntry(openId) : undefined;
      if (entry) discard(entry);
    },
  });
  const editor = h("div", { class: "sb-editor", "data-testid": "pj-cl-editor" }, edBody, foot.el);
  /** What the editor shows now: the id of its short and the shape of its body; the body is drawn again only when that changes. */
  let bodyShape = "";
  let studioHost: HTMLElement | null = null;
  let studioShape = "";

  // ---- the state the page keeps ----------------------------------------------------------------------------------------------------------
  const hasVideo = (): boolean => state?.project.sources.some((source) => source.hasVideo && source.kind !== "audio") ?? false;
  const transcriptDone = (): boolean => state?.project.transcript.status === "done";
  const searching = (): boolean => starting || run?.status === "running";
  const message = (error: unknown): string => t("pj.cl.run.failed.request", { message: error instanceof ApiError ? error.code : error instanceof Error ? error.message : "?" });
  /** A moment of the past for the page's language: date and time. */
  const when = (ms: number): string => new Date(ms).toLocaleString(getLang(), { dateStyle: "medium", timeStyle: "short" });
  const renderContext = (): RenderContext => ({ hasVideo: hasVideo(), transcriptDone: transcriptDone(), endLine: t("pj.cl.fx.endLine") });
  const jobsNow = (): JobRecord[] => state?.jobs ?? [];
  const studioOn = (): boolean => state?.settings.studioRender === true;
  const calibration = (): number => state?.settings.renderCalibration ?? 1;

  /** The state of an approved short; one whose render just finished is not "deleted" while the exports are read again (the file is on its way onto the list). */
  function viewOf(clip: ClipProject): ShortView {
    const next = shortView(clip, jobsNow(), exports, renderContext());
    const before = lastViews.get(clip.id);
    if (next.state === "deleted" && exportsPending && before) return before;
    lastViews.set(clip.id, next);
    return next;
  }

  /** A draft of a proposal as an approved short: what approving it would save. */
  function projectOf(clip: ClipSuggestion): ClipProject {
    const parts = clipSegments(clip);
    return {
      id: clip.id,
      parentSid: api.sid,
      s: clip.s,
      e: clip.e,
      preset: hasVideo() ? CLIP_PRESET : AUDIO_CLIP_PRESET,
      name: clip.title,
      // the hook text starts as the proposal's opening line (its title when there is none) and is the person's to change
      hook: cleanHookText(clip.hook ?? clip.title),
      ...(parts.length > 1 ? { segments: parts.map((part) => ({ s: part.s, e: part.e })) } : {}),
    };
  }

  /** The list: approved shorts and the proposals that are not approved, in the order they lie in the recording. */
  function items(): Item[] {
    const approved = saved.clips.map((clip): Item => {
      const shortState = viewOf(clip);
      return { kind: "saved", id: clip.id, clip, view: shortState, state: shortState.state };
    });
    const known = new Set(saved.clips.map((clip) => clip.id));
    const proposals = entries()
      .filter((entry) => !known.has(entry.clip.id))
      .map((entry): Item => ({ kind: "proposal", id: entry.clip.id, clip: projectOf(entry.clip), entry, state: "proposal" }));
    return [...approved, ...proposals].sort((a, b) => a.clip.s - b.clip.s);
  }

  const findEntry = (id: string): Entry | undefined => entries().find((entry) => entry.clip.id === id);

  /** The clip with what the person typed and the page did not save yet (the preview and the file name show it at once). */
  function withDrafts(clip: ClipProject): ClipProject {
    const draft = drafts.get(clip.id);
    if (!draft) return clip;
    const name = draft.name?.trim();
    const style = styleOf(clip);
    const endLine = draft.endLine === undefined ? style.endLine : draft.endLine.trim().slice(0, END_LINE_MAX);
    const rest = without(style, "endLine");
    return {
      ...clip,
      name: name ? name : clip.name,
      ...(draft.hook !== undefined ? { hook: cleanHookText(draft.hook) } : {}),
      ...(draft.endLine !== undefined ? { style: { ...rest, ...(endLine ? { endLine } : {}) } } : {}),
    };
  }

  // ---- the open short, for the other columns ----------------------------------------------------------------------------------------
  function fileOf(item: Item): OpenFile | null {
    const record = item.view?.record;
    const finished = item.view?.finished;
    if (!record?.exists || !finished) return null;
    const audio = presetById(record.preset)?.kind === "audio";
    const name = withDrafts(item.clip).name;
    const version = `&v=${encodeURIComponent(finished.id)}`;
    return {
      url: `${api.mediaUrl(record.file)}${version}`,
      srtUrl: !audio && finished.params.captions ? `${api.mediaUrl(srtOf(record.file))}${version}` : null,
      downloadName: downloadName(name, record.file.split(".").pop() ?? (audio ? "mp3" : "mp4")),
      srtName: downloadName(name, "srt"),
      bytes: record.bytes,
      durationMs: record.durationMs,
      createdAtMs: record.createdAtMs,
      audio,
    };
  }

  function openOf(item: Item): OpenShort {
    const words = transcript?.words ?? [];
    const fragments = clipSegments(item.clip).map((part) => ({ s: part.s, e: part.e }));
    const shown = withDrafts(item.clip);
    const proposal = item.kind === "proposal";
    const request = proposal && item.entry ? requestOfProposal(item.id, fragments, words, cleanHookText(item.entry.clip.hook ?? item.entry.clip.title), transcriptDone(), DEFAULT_CAPTIONS) : requestOfSaved(shown, fragments, words, transcriptDone(), t("pj.cl.fx.endLine"));
    const active = item.view && (item.view.state === "queued" || item.view.state === "rendering") ? item.view.job : undefined;
    return {
      id: item.id,
      name: shown.name,
      state: item.state,
      request,
      fragments,
      setEdge: (edge, atMs) => setEdge(item.id, edge, atMs),
      ...(isVideoShort(item.clip) ? {} : { audio: true }),
      file: proposal ? null : fileOf(item),
      changed: item.view?.changed ?? false,
      job: active,
      render: () => (proposal ? undefined : renderOne(item.id)),
      estimateMs: estimateMsOf(item.clip, calibration()),
    };
  }

  /** Tells the listeners about the open short when something they draw changed (the words are not compared: a new transcript changes the stamp). */
  function emitOpen(list: Item[]): void {
    const item = openId ? list.find((candidate) => candidate.id === openId) : undefined;
    const next = item ? openOf(item) : null;
    const job = next?.job;
    const signature = JSON.stringify(
      next === null
        ? null
        : [next.id, next.name, next.state, { ...next.request, words: transcript?.words.length ?? 0, transcript: transcriptWordsStamp }, next.fragments, next.audio ?? false, next.file, next.changed, job ? [job.id, job.status, job.stage, Math.round(job.progress * 100), job.timing] : null, next.estimateMs],
    );
    if (signature === lastOpenSignature) return;
    lastOpenSignature = signature;
    lastOpen = next;
    for (const listener of [...openListeners]) listener(next);
  }

  // ---- loading ---------------------------------------------------------------------------------------------------------------------------
  /** Reads the export records: whether the file of a finished render is on the server decides "ready" or "file removed". */
  async function loadExports(): Promise<void> {
    const seq = ++exportsSeq;
    exportsPending = true;
    window.clearTimeout(exportsRetry);
    try {
      const list = await api.exports();
      if (disposed || seq !== exportsSeq) return;
      exports = list;
      exportsLoaded = true;
    } catch {
      if (disposed || seq !== exportsSeq) return;
      // the list is read again on the next render or refresh; until it was read once the board waits for it
      if (!exportsLoaded) exportsRetry = window.setTimeout(() => void loadExports(), 3000);
    }
    exportsPending = false;
    paint();
  }

  async function loadTranscript(stamp: string): Promise<void> {
    const seq = ++transcriptSeq;
    try {
      const words = await api.transcript();
      if (disposed || seq !== transcriptSeq) return;
      transcript = words;
      transcriptWordsStamp = stamp;
    } catch {
      // the board still shows without the words; a range cannot be moved until they are there
    }
    paint();
  }

  /** What the model control says before a click: the estimate of this run, whether the transcript leaves the server, or why the control is off. */
  function paintModel(): void {
    const offer = view?.model;
    const ready = view?.status === "ready" && offer !== undefined;
    moreMenu.hidden = !transcriptDone() || !ready;
    if (!ready) return;
    const estimate = offer.estimate;
    modelButton.disabled = searching() || !offer.available || estimate === null;
    const lines: (HTMLElement | null)[] = [];
    if (!offer.available) lines.push(h("p", { class: "hint", "data-testid": "pj-cl-model-none" }, t("pj.cl.model.none")));
    else if (estimate !== null) {
      const tokens = estimate.inputTokens.toLocaleString(getLang());
      const model = offer.model ?? "";
      // a price the host set or the code knows is shown whatever the address; without one, a model on this machine has no per-call price
      const cost = estimate.usdTypical !== null && estimate.usdMax !== null ? t("pj.cl.model.cost", { typical: usd(estimate.usdTypical), max: usd(estimate.usdMax), model }) : offer.local ? t("pj.cl.model.cost.local", { model, tokens }) : t("pj.cl.model.cost.tokens", { model, tokens });
      lines.push(h("p", { class: "hint", "data-testid": "pj-cl-model-cost", "data-usd-typical": String(estimate.usdTypical ?? ""), "data-usd-max": String(estimate.usdMax ?? "") }, cost));
      if (!offer.local) lines.push(h("p", { class: "hint", "data-testid": "pj-cl-model-remote" }, t("pj.cl.model.remote")));
      // the click replaces the list the model made before: said here, before the click, and the rules' proposals stay
      if (offer.replaces) lines.push(h("p", { class: "hint", "data-testid": "pj-cl-model-replaces" }, t("pj.cl.model.replaces", { when: when(offer.replaces.createdAtMs), count: offer.replaces.count })));
    }
    setChildren(modelInfo, ...lines);
  }

  /** Asks the server for the stored proposals (it recomputes first when they are stale). A list that is new to the page replaces the cards; the same list leaves them as they are, edits included. */
  async function loadProposals(): Promise<void> {
    if (!transcriptDone() || disposed) return;
    const seq = ++proposalsSeq;
    try {
      const next = await api.proposals();
      if (disposed || seq !== proposalsSeq) return;
      requestError = null;
      view = next;
      if (next.status === "ready") {
        // a proposal that was discarded a moment ago waits for its "Undo" time: the server still lists it, the page does not
        const waiting = new Set([...pendingDiscards.values()].map((item) => item.entry.serverId));
        const entryOf = (clip: ClipSuggestion, list: ProposalList, outdated: OutdatedReason | null): Entry => ({ clip: { ...clip }, list, outdated, serverId: clip.id });
        // each list is replaced on the page only when it is new to it; the other keeps its cards (and the points the person moved)
        const rules = `${next.rules.runId ?? ""}|${next.rules.createdAtMs}`;
        const made = next.modelList;
        const model = made === null ? "" : `${made.runId ?? ""}|${made.createdAtMs}|${JSON.stringify(made.staleness)}`;
        if (rules !== shownList.rule) {
          shownList.rule = rules;
          ruleEntries = next.rules.proposals.filter((clip) => !waiting.has(clip.id)).map((clip) => entryOf(clip, "rule", null));
        }
        if (model !== shownList.model) {
          shownList.model = model;
          const outdated = new Map((made?.staleness.outdated ?? []).map((item) => [item.id, item.reason]));
          modelEntries = (made?.proposals ?? []).filter((clip) => !waiting.has(clip.id)).map((clip) => entryOf(clip, "model", outdated.get(clip.id) ?? null));
        }
      }
    } catch (error) {
      if (disposed || seq !== proposalsSeq) return;
      requestError = message(error);
    }
    proposalsLoaded = true;
    suggestButton.disabled = searching() || !transcriptDone();
    paintModel();
    renderNotes();
    paint();
  }

  /** Takes a run the server reported: one that ended brings the stored proposals in; a running one is followed until it ends. */
  async function takeRun(next: ShortsRun | null): Promise<void> {
    window.clearTimeout(pollTimer);
    run = next;
    if (next && next.status !== "running" && next.id !== handledRunId) {
      handledRunId = next.id;
      if (next.status === "done") await loadProposals();
    }
    if (disposed) return;
    suggestButton.disabled = searching() || !transcriptDone();
    paintModel();
    renderNotes();
    if (next?.status === "running") pollTimer = window.setTimeout(() => void follow(), RUN_POLL_MS);
  }

  /** Asks the server how the run is doing. A failed look is shown, with the retry; the page keeps asking while the run is active. */
  async function follow(): Promise<void> {
    try {
      const { run: latest } = await api.shortsRun();
      requestError = null;
      // a run that ended before this page opened was handled by the stored proposals the page asked for itself
      if (handledRunId === null && latest && latest.status !== "running") handledRunId = latest.id;
      await takeRun(latest);
    } catch (error) {
      if (disposed) return;
      requestError = message(error);
      renderNotes();
      // a short outage must not end the watching: the run goes on server-side
      if (run?.status === "running") pollTimer = window.setTimeout(() => void follow(), RUN_POLL_MS * 3);
    }
  }

  /** "Propose again" (the rules, free) or, from the priced control, one request to the model. */
  function suggest(model: boolean): void {
    // a second click while a run is active starts nothing: the server hands the active run back, and the buttons are disabled anyway
    if (searching()) return;
    starting = true;
    requestError = null;
    suggestButton.disabled = true;
    paintModel();
    renderNotes();
    void (async () => {
      try {
        const { run: started } = await api.suggestClips(model);
        starting = false;
        await takeRun(started);
      } catch (error) {
        starting = false;
        if (disposed) return;
        requestError = message(error);
        suggestButton.disabled = !transcriptDone();
        paintModel();
        renderNotes();
      }
    })();
  }

  // ---- the notes above the list: the search, its failures, what the model did ---------------------------------------------------------
  /** What the model did in the finished run: used, or why it was not (the rules answered instead). */
  function modelNote(result: NonNullable<ShortsRun["result"]>): HTMLElement | null {
    if (!result.llmAsked) return null;
    const outcome = result.llmUsed ? "used" : "failed";
    const el = banner(result.llmUsed ? "info" : "warn", result.llmUsed ? t("pj.cl.llm.used") : `${t("pj.cl.llm.failed")} ${result.llmFailure ? t("pj.cl.llm.reason", { reason: llmReason(result.llmFailure) }) : ""}`.trim(), "pj-cl-llm-note");
    el.setAttribute("data-state", outcome);
    if (result.llmFailure !== null) el.setAttribute("data-failure", result.llmFailure);
    return el;
  }

  /** A clear reason class for a run or a click that failed, with the way to try again. */
  function failureBlock(): HTMLElement | null {
    const reason = run?.status === "failed" && !starting ? run.error : null;
    if (reason === null && requestError === null) return null;
    const el = banner("error", reason !== null ? t(`pj.cl.run.failed.${reason}` as MessageKey) : (requestError ?? ""), "pj-cl-run-error");
    el.setAttribute("data-reason", reason ?? "request");
    if (reason === "server_error" && run?.detail) el.append(h("details", {}, h("summary", {}, t("pj.job.details")), h("pre", { class: "job-raw" }, run.detail)));
    el.append(h("div", { class: "row" }, h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-retry", disabled: searching(), onclick: () => suggest(false) }, t("pj.cl.run.retry"))));
    return el;
  }

  function progressBlock(): HTMLElement | null {
    if (!searching()) return null;
    const stage = starting ? "queued" : (run?.stage ?? "queued");
    const key = (["transcript", "model", "rules", "queued"].includes(stage) ? `pj.cl.run.${stage}` : "pj.cl.run.queued") as MessageKey;
    return h(
      "div",
      { class: "stack", role: "status", "aria-live": "polite", "data-testid": "pj-cl-searching", "data-stage": stage },
      h("p", { class: "ws-now" }, t("pj.cl.suggesting")),
      h("p", { class: "hint", "data-testid": "pj-cl-searching-stage" }, t(key)),
    );
  }

  /** The staleness line of the model's list: what the episode edit since it was made did to it, in words. Null when nothing happened. */
  function staleLine(): HTMLElement | null {
    const list = view?.modelList;
    if (!list) return null;
    const { edited, transcriptChanged, outdated } = list.staleness;
    if (!edited && !transcriptChanged) return null;
    const text = transcriptChanged ? t("pj.cl.model.stale.transcript") : outdated.length > 0 ? t("pj.cl.model.stale.cut", { count: outdated.length }) : t("pj.cl.model.stale.fine");
    return h("p", { class: "hint clip-stale", "data-testid": "pj-cl-model-stale", "data-edited": String(edited), "data-transcript": String(transcriptChanged), "data-outdated": String(outdated.length) }, text);
  }

  function renderNotes(): void {
    // the note of the model's run belongs to the list that run made; a newer list (the rules' again, a new transcript) has none
    const result = run?.status === "done" && run.result && (view?.modelList?.runId === run.id || view?.rules.runId === run.id) ? run.result : null;
    const made = view?.modelList;
    setChildren(
      notesHost,
      progressBlock(),
      failureBlock(),
      result ? modelNote(result) : null,
      // a list that was paid for stays on the page while the transcript is made again or has failed
      made ? h("p", { class: "hint", "data-testid": "pj-cl-model-made" }, t("pj.cl.model.made", { when: when(made.createdAtMs) })) : null,
      made ? staleLine() : null,
      made && modelEntries.length === 0 ? h("p", { class: "hint", "data-testid": "pj-cl-model-empty" }, t("pj.cl.model.empty")) : null,
    );
  }

  // ---- saving the approved list -----------------------------------------------------------------------------------------------------
  /** Saves the clip list on the revision the page knows; a list that changed in another window is loaded instead. */
  async function persist(clips: ClipProject[]): Promise<void> {
    setChildren(conflictHost);
    try {
      saved = await api.saveClips(saved.rev, clips);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "clips_conflict") throw error;
      saved = await api.clips();
      setChildren(conflictHost, banner("warn", t("pj.cl.conflict"), "pj-cl-conflict"));
    } finally {
      if (!disposed) paint();
    }
  }

  /** Changes the approved list: `change` gets the list as it is after the saves before it, and the result is saved on that revision. */
  function mutate(change: (clips: ClipProject[]) => ClipProject[]): Promise<void> {
    const work = saving.then(() => persist(change(saved.clips)));
    saving = work.catch(() => undefined);
    return work;
  }

  /** Changes one saved short; the server keeps it (the hook text, the effect choices, the caption preset), so a reload or another browser shows the same. */
  const patchClip = (id: string, patch: (clip: ClipProject) => ClipProject, done?: () => void): void => void hooks.run(() => mutate((clips) => clips.map((item) => (item.id === id ? patch(item) : item))).then(done));

  const patchStyle = (id: string, change: (style: ShortStyle) => ShortStyle): void => patchClip(id, (clip) => ({ ...clip, style: normalizeStyle(change(styleOf(clip))) }));

  // ---- typing: the hook, the name, the line of the end card --------------------------------------------------------------------------
  function commitText(id: string, field: "name" | "hook" | "endLine", commit: boolean): void {
    const clip = saved.clips.find((item) => item.id === id);
    const draft = drafts.get(id);
    const value = draft?.[field];
    if (!clip || value === undefined) return;
    const clear = (): void => {
      const now = drafts.get(id);
      if (now?.[field] === value) {
        const rest = without(now, field);
        if (Object.keys(rest).length === 0) drafts.delete(id);
        else drafts.set(id, rest);
      }
    };
    if (field === "name") {
      const name = value.trim().slice(0, 120);
      if (name === "") {
        // an empty name is not saved: when the person leaves the field it shows the saved one again
        if (commit) {
          const input = edBody.querySelector<HTMLInputElement>('[data-field="name"]');
          if (input) input.value = clip.name;
          clear();
        }
        return;
      }
      if (name === clip.name) return clear();
      patchClip(id, (item) => ({ ...item, name }), clear);
    } else if (field === "hook") {
      const hook = cleanHookText(value);
      if (hook === hookTextOf(clip)) return clear();
      patchClip(id, (item) => ({ ...item, hook }), clear);
    } else {
      const line = value.trim().slice(0, END_LINE_MAX);
      if (line === (styleOf(clip).endLine ?? "")) return clear();
      patchStyle(id, (style) => (line === "" ? without(style, "endLine") : { ...style, endLine: line }));
      // the style patch has no "done" step of its own: the draft goes when the save is through
      void saving.then(clear);
    }
  }

  function onText(id: string, field: "name" | "hook" | "endLine", value: string, commit: boolean): void {
    drafts.set(id, { ...drafts.get(id), [field]: value });
    const key = `${id}:${field}`;
    const old = pendingEdits.get(key);
    if (old) window.clearTimeout(old.timer);
    const flush = (): void => {
      pendingEdits.delete(key);
      commitText(id, field, commit);
    };
    if (commit) flush();
    else pendingEdits.set(key, { timer: window.setTimeout(flush, TYPING_SAVE_MS), run: flush });
    emitOpen(items());
  }

  /** Saves what the person typed and is still waiting for its pause: a render or a removal reads the short as the server has it. */
  function flushEdits(): void {
    for (const edit of [...pendingEdits.values()]) {
      window.clearTimeout(edit.timer);
      edit.run();
    }
  }

  // ---- rendering ----------------------------------------------------------------------------------------------------------------------------
  const nameOf = (id: string): string | undefined => knownNames.get(id);

  /** Starts the render of one approved short with what is stored for it: it waits for the saves in flight (a choice made a moment ago), then reads the short as the server has it. */
  function renderOne(id: string): void {
    void hooks.run(async () => {
      flushEdits();
      await saving;
      const clip = saved.clips.find((item) => item.id === id);
      if (clip) await api.startJob("render", { ...renderParamsOf(clip, renderContext()), clip: clip.id });
    });
  }

  /** The approved shorts "Render approved" would queue: the ones without a file, or with a file that is gone, or whose settings changed. Not one that is queued or running. */
  function renderableNow(): { clip: ClipProject; view: ShortView }[] {
    const ctx = renderContext();
    return renderable(saved.clips.map((clip) => ({ clip, view: viewOf(clip) }))).filter(({ clip }) => !isVideoShort(clip) || ctx.hasVideo);
  }

  /** One click queues every approved short that needs a render, one job each, and says how many and how long in all. */
  function renderAll(): void {
    const list = renderableNow();
    if (list.length === 0) return;
    let queued = 0;
    void hooks
      .run(async () => {
        flushEdits();
        await saving;
        for (const { clip } of list) {
          const current = saved.clips.find((item) => item.id === clip.id) ?? clip;
          await api.startJob("render", { ...renderParamsOf(current, renderContext()), clip: current.id });
          queued += 1;
        }
      })
      .then(() => {
        if (queued === 0 || disposed) return;
        const total = list.slice(0, queued).reduce((sum, { clip }) => sum + estimateMsOf(clip, calibration()), 0);
        showToast({ text: t(`sb.batch.${pluralForm(getLang(), queued)}` as MessageKey, { count: queued, time: aboutClock(total) }), testId: "pj-cl-toast-batch" });
      });
  }

  function cancelJob(job: JobRecord): void {
    const clipId = typeof job.params.clip === "string" ? job.params.clip : "";
    void hooks.run(() => api.cancelJob(job.id)).then(() => {
      if (!disposed && job.kind === "render") showToast({ text: t("sb.toast.canceled", { name: nameOf(clipId) ?? "" }), testId: "pj-cl-toast-canceled" });
    });
  }

  // ---- approving, discarding, removing --------------------------------------------------------------------------------------------------
  /** Approving a proposal saves it with everything the caption and render stage needs: the excerpts in order, the title and the hook. It stays open, as the editor of an approved short. */
  function approve(entry: Entry): void {
    const clip = projectOf(entry.clip);
    if (saved.clips.some((item) => item.id === clip.id)) return;
    void hooks
      .run(() => mutate((clips) => (clips.some((item) => item.id === clip.id) ? clips : [...clips, clip])))
      .then(() => {
        if (!disposed) showToast({ text: t("sb.toast.kept", { name: clip.name }), testId: "pj-cl-toast-kept" });
      });
  }

  /** Sends the discard to the server, which remembers it, so a reload does not bring the proposal back. */
  function sendDiscard(record: PendingDiscard): void {
    pendingDiscards.delete(record.entry.clip.id);
    void api.discardProposal(record.entry.list, record.entry.serverId, leaving).catch((error: unknown) => {
      if (disposed) return;
      requestError = message(error);
      renderNotes();
    });
  }

  /** Takes a proposal off the list at once. The server hears of it when the "Undo" time is over (or the page is left); "Undo" puts the card back where it was. */
  function discard(entry: Entry): void {
    const array = entry.list === "rule" ? ruleEntries : modelEntries;
    const index = array.indexOf(entry);
    if (index < 0) return;
    const before = items().filter((item) => item.kind === "proposal");
    const at = before.findIndex((item) => item.id === entry.clip.id);
    const next = before[at + 1] ?? before[at - 1];
    if (entry.list === "rule") ruleEntries = ruleEntries.filter((item) => item !== entry);
    else modelEntries = modelEntries.filter((item) => item !== entry);
    if (openId === entry.clip.id) setOpen(next?.id ?? null);
    const record: PendingDiscard = {
      entry,
      index,
      undone: false,
      toast: showToast({
        text: t("sb.toast.discarded", { name: entry.clip.title }),
        ms: UNDO_MS,
        testId: "pj-cl-toast-discarded",
        actions: [{ label: t("sb.undo"), testId: "pj-cl-undo-discard", run: () => undoDiscard(record) }],
        onGone: () => {
          if (!record.undone) sendDiscard(record);
        },
      }),
    };
    pendingDiscards.set(entry.clip.id, record);
    renderNotes();
    paint();
  }

  function undoDiscard(record: PendingDiscard): void {
    record.undone = true;
    pendingDiscards.delete(record.entry.clip.id);
    if (!findEntry(record.entry.clip.id)) {
      if (record.entry.list === "rule") ruleEntries = [...ruleEntries.slice(0, record.index), record.entry, ...ruleEntries.slice(record.index)];
      else modelEntries = [...modelEntries.slice(0, record.index), record.entry, ...modelEntries.slice(record.index)];
    }
    setOpen(record.entry.clip.id);
    renderNotes();
  }

  /** Removes an approved short at once, without asking; the message offers to bring it back where it was. Files already rendered stay in Exports. */
  function remove(id: string): void {
    const index = saved.clips.findIndex((item) => item.id === id);
    const clip = saved.clips[index];
    if (!clip) return;
    flushEdits();
    drafts.delete(id);
    if (openId === id) setOpen(null);
    void hooks.run(() => mutate((clips) => clips.filter((item) => item.id !== id)));
    showToast({
      text: t("sb.toast.deleted", { name: clip.name }),
      ms: UNDO_MS,
      testId: "pj-cl-toast-deleted",
      actions: [
        {
          label: t("sb.undo"),
          testId: "pj-cl-undo-delete",
          run: () => {
            void hooks.run(() => mutate((clips) => (clips.some((item) => item.id === id) ? clips : [...clips.slice(0, index), clip, ...clips.slice(index)])));
            setOpen(id);
          },
        },
      ],
    });
  }

  // ---- moving the range from the transcript -----------------------------------------------------------------------------------------------
  /** Moves the start or the end of the fragment nearest to `atMs` to the word there. Returns null, or a sentence for the person saying why it was refused. */
  function setEdge(id: string, edge: "s" | "e", atMs: number): string | null {
    const item = items().find((candidate) => candidate.id === id);
    if (!item) return null;
    const fragments = clipSegments(item.clip).map((part) => ({ s: part.s, e: part.e }));
    const move = moveEdge(fragments, transcript?.words ?? [], edge, atMs);
    if (!move.ok) return t(`sb.edge.${move.reason}` as MessageKey);
    if (!move.changed) return null;
    if (item.kind === "saved") {
      patchClip(id, (clip) => withFragments(clip, move.fragments));
      return null;
    }
    const entry = item.entry;
    const target = move.fragments[move.index];
    if (!entry || !target) return null;
    // a proposal is edited here, not on the server: its id follows its excerpts, so the open short follows its id
    const edited = adjustClip(entry.clip, transcript?.words ?? [], edge === "s" ? { sMs: target.s } : { eMs: target.e }, move.index);
    if (openId === entry.clip.id) setOpen(edited.id);
    entry.clip = edited;
    paint();
    return null;
  }

  // ---- opening a short -----------------------------------------------------------------------------------------------------------------------
  function setOpen(id: string | null): void {
    openId = id;
    if (id) openMemory.set(api.sid, id);
    else openMemory.delete(api.sid);
    paint();
  }

  function setFilter(next: Filter): void {
    filter = next;
    paint();
  }

  /** "Review": opens the first proposal on the list. */
  function reviewNext(): void {
    const first = items().find((item) => item.kind === "proposal");
    if (first) setOpen(first.id);
  }

  // ---- drawing --------------------------------------------------------------------------------------------------------------------------------
  const letterOf = (item: Item): string => {
    const first = transcript?.words.find((word) => word.s >= item.clip.s);
    const speaker = first ? state?.project.participants.find((participant) => participant.id === first.pid)?.name ?? transcript?.speakers.find((entry) => entry.pid === first.pid)?.name : undefined;
    return (speaker ?? item.clip.name).trim().charAt(0).toUpperCase() || "?";
  };

  /** What waits before a queued render, as a list: the renders and other jobs that started or were asked for earlier. */
  function aheadOf(job: JobRecord): string {
    return jobsNow()
      .filter((other) => other.id !== job.id && ACTIVE_JOB.has(other.status) && (other.status === "running" || other.createdAtMs < job.createdAtMs))
      .sort((a, b) => (a.status === "running" ? 0 : 1) - (b.status === "running" ? 0 : 1) || a.createdAtMs - b.createdAtMs)
      .map((other) => (other.kind === "render" && typeof other.params.clip === "string" ? t("sb.foot.queued.job", { name: nameOf(other.params.clip) ?? "" }) : t("sb.foot.queued.other")))
      .join(", ");
  }

  function cardOf(item: Item): CardData {
    const parts = clipSegments(item.clip);
    const job = item.view?.job;
    const rendering = item.view?.state === "rendering" && job;
    const queued = item.view?.state === "queued" && job;
    const ahead = job?.timing?.queueAhead ?? 0;
    const style = styleOf(item.clip);
    return {
      kind: item.kind,
      id: item.id,
      state: item.state,
      name: item.kind === "saved" ? item.clip.name : (item.entry?.clip.title ?? item.clip.name),
      meta: t("sb.card.meta", { length: formatClock(clipLengthMs(item.clip)), fragments: fragmentsWord(parts.length), start: formatClock(item.clip.s).replace(/\.\d$/, "") }),
      start: item.clip.s,
      end: item.clip.e,
      segments: parts.length,
      list: item.entry?.list ?? null,
      why: item.entry ? (item.entry.clip.why ?? REASON_TEXT[item.entry.clip.reasons[0] ?? ""]?.[getLang()] ?? null) : null,
      outdated: item.entry?.outdated ? t(`pj.cl.model.outdated.${item.entry.outdated}` as MessageKey) : null,
      changed: item.view?.changed ?? false,
      open: item.id === openId,
      letter: letterOf(item),
      hookOn: item.kind === "saved" ? style.hookCard && isVideoShort(item.clip) : true,
      captionsOn: item.kind === "saved" ? isVideoShort(item.clip) && style.captions !== "off" : transcriptDone(),
      live: rendering
        ? { mode: "rendering", stage: stageWords(job), detail: "", fill: renderStage(job) === "encode" ? encodePercent(job) : null }
        : queued
          ? { mode: "queued", stage: stageWords(job), detail: [ahead > 0 ? t("sh.eta.ahead", { count: ahead }) : "", etaWords(job)].filter(Boolean).join(" · "), fill: null }
          : null,
    };
  }

  function paintToolbar(list: Item[]): void {
    const counts = countsOf(list.map((item) => item.state));
    for (const [id, { button, count }] of filterButtons) {
      button.setAttribute("aria-pressed", String(id === filter));
      count.textContent = String(counts[id]);
      button.dataset.count = String(counts[id]);
    }
    const waiting = renderableNow().length;
    renderAllButton.hidden = waiting === 0;
    renderAllButton.textContent = t("sb.renderAll", { count: waiting });
  }

  function paintRail(list: Item[]): void {
    const visible = list.filter((item) => inFilter(item.state, filter));
    const proposals = list.filter((item) => item.kind === "proposal").length;
    const elements: HTMLElement[] = [];
    if (proposals > 0 && (filter === "all" || filter === "proposal")) {
      reviewText.textContent = t(`sb.review.${pluralForm(getLang(), proposals)}` as MessageKey, { count: proposals });
      elements.push(reviewBar);
    }
    const alive = new Set<string>();
    for (const item of visible) {
      const key = `${item.kind}:${item.id}`;
      alive.add(key);
      let handle = cardHandles.get(key);
      if (!handle) {
        handle = shortCard({
          open: (id) => setOpen(id),
          keep: (id) => {
            const entry = findEntry(id);
            if (entry) approve(entry);
          },
          discard: (id) => {
            const entry = findEntry(id);
            if (entry) discard(entry);
          },
        });
        cardHandles.set(key, handle);
      }
      handle.patch(cardOf(item));
      elements.push(handle.el);
    }
    for (const key of [...cardHandles.keys()]) if (!alive.has(key)) cardHandles.delete(key);
    if (visible.length === 0) {
      emptyNote.textContent = list.length === 0 ? t("pj.cl.none") : t("sb.rail.empty");
      if (savedLoaded && exportsLoaded && (list.length > 0 || (view?.status === "ready" && transcriptDone()))) elements.push(emptyNote);
    }
    placeChildren(rail, elements);
  }

  /** The first time the board has everything it needs, the remembered short opens, else the first on the list. */
  function autoOpen(list: Item[]): void {
    if (autoOpened) return;
    if (!savedLoaded || !exportsLoaded || (transcriptDone() && !proposalsLoaded)) return;
    autoOpened = true;
    if (openId && list.some((item) => item.id === openId)) return;
    openId = list[0]?.id ?? null;
    if (openId) openMemory.set(api.sid, openId);
  }

  function footOf(item: Item): FootData {
    const short = item.view;
    const job = short && (short.state === "queued" || short.state === "rendering" || short.state === "failed") ? short.job : undefined;
    const video = isVideoShort(item.clip);
    return {
      kind: item.kind,
      state: item.state,
      changed: short?.changed ?? false,
      job,
      position: item.kind === "proposal" ? positionOf(item.id) : null,
      when: short?.record?.exists ? when(short.record.createdAtMs) : null,
      estimate: aboutClock(estimateMsOf(item.clip, calibration())),
      ahead: job && short?.state === "queued" ? aheadOf(job) : "",
      canRender: !video || hasVideo(),
      nowMs: Date.now(),
    };
  }

  /** "Proposal 2 of 5": the place of a proposal among the ones that wait. */
  function positionOf(id: string): { n: number; m: number } | null {
    const proposals = items().filter((item) => item.kind === "proposal");
    const at = proposals.findIndex((item) => item.id === id);
    return at < 0 ? null : { n: at + 1, m: proposals.length };
  }

  /** The editor of the open short: its body is drawn again only when its shape changes (a field in use keeps the focus and its text), its foot is brought up to date every time. */
  function paintEditor(list: Item[]): void {
    const item = openId ? list.find((candidate) => candidate.id === openId) : undefined;
    if (!item) {
      if (bodyShape !== "none") {
        bodyShape = "none";
        studioHost = null;
        studioShape = "";
        setChildren(edBody, emptyEditor);
      }
      foot.el.hidden = true;
      return;
    }
    foot.el.hidden = false;
    const shown = withDrafts(item.clip);
    const fragments = clipSegments(item.clip).map((part) => ({ s: part.s, e: part.e }));
    let shape: string;
    let build: () => HTMLElement;
    if (item.kind === "saved" && item.view) {
      const data = { clip: item.clip, state: item.view.state, hasVideo: hasVideo(), transcriptDone: transcriptDone(), fragments, drafts: drafts.get(item.id) ?? {}, foldOpen: openFolds.has(item.id) };
      shape = `saved|${savedBodySignature(data)}`;
      build = () => {
        const body = savedBody(data, {
          text: (field, value, commit) => onText(item.id, field, value, commit),
          style: (change) => patchStyle(item.id, change),
          preset: (preset) => patchClip(item.id, (clip) => ({ ...clip, preset })),
          reveal: (ms) => hooks.revealInTranscript?.(ms),
          remove: () => remove(item.id),
          fold: (open) => void (open ? openFolds.add(item.id) : openFolds.delete(item.id)),
        });
        studioHost = body.studio;
        studioShape = "";
        return body.el;
      };
    } else if (item.entry) {
      const entry = item.entry;
      const names = new Map((state?.project.participants ?? []).map((participant) => [participant.id, participant.name]));
      const speakers = entry.clip.speakers.length > 0 ? t("pj.cl.speakers", { names: entry.clip.speakers.map((pid) => names.get(pid) ?? pid).join(", ") }) : "";
      shape = `proposal|${JSON.stringify([entry.clip.id, entry.clip.title, entry.clip.hook, entry.clip.why, entry.clip.reasons, fragments, speakers, entry.outdated, entry.list, getLang()])}`;
      build = () => {
        studioHost = null;
        return proposalBody({ clip: entry.clip, fragments, speakers, outdated: entry.outdated, hook: cleanHookText(entry.clip.hook ?? entry.clip.title), list: entry.list }, (ms) => hooks.revealInTranscript?.(ms));
      };
    } else return;
    if (shape !== bodyShape) {
      bodyShape = shape;
      const active = document.activeElement;
      const focused = active instanceof HTMLInputElement && edBody.contains(active) ? { testId: active.dataset.testid, start: active.selectionStart, end: active.selectionEnd } : null;
      const top = edBody.scrollTop;
      setChildren(edBody, build());
      edBody.scrollTop = top;
      if (focused?.testId) {
        const again = edBody.querySelector<HTMLInputElement>(`[data-testid="${focused.testId}"]`);
        again?.focus();
        if (again && focused.start !== null && focused.end !== null) again.setSelectionRange(focused.start, focused.end);
      }
    }
    foot.patch(footOf(item));
    paintStudio(item, shown);
  }

  // ---- the full edit (the studio render), under a fold of the open short ---------------------------------------------------------------------
  function startStudio(clip: ClipProject): void {
    void hooks.run(() => api.startJob("short-studio-render", { clip: clip.id, card3d: card3dChoice.get(clip.id) ?? true }));
  }
  /** The 3D end card switch of the full edit of each approved short: on unless the host turns it off, a choice of the next full edit. */
  const card3dChoice = new Map<string, boolean>();

  /** The full edit of an approved short: what it is in one line, the 3D card switch, and the button. Nothing at all when the server has no renderer for it, or the project has no picture. */
  function studioOffer(clip: ClipProject): Node | null {
    if (!studioOn() || !isVideoShort(clip) || !hasVideo()) return null;
    const busy = jobsNow().some((job) => job.kind === "short-studio-render" && job.params.clip === clip.id && ACTIVE_JOB.has(job.status));
    const card = h("input", { type: "checkbox", "data-testid": "pj-cl-studio-3d" });
    card.checked = card3dChoice.get(clip.id) ?? true;
    card.addEventListener("change", () => void card3dChoice.set(clip.id, card.checked));
    return h(
      "div",
      { class: "stack", "data-testid": "pj-cl-studio" },
      h(
        "div",
        { class: "row" },
        h("button", { type: "button", class: "btn btn-small btn-primary", "data-testid": "pj-cl-studio-start", disabled: busy, onclick: () => startStudio(clip) }, t("pj.cl.studio")),
        h("label", { class: "row" }, card, h("span", {}, t("pj.cl.studio.card3d"))),
      ),
      h("p", { class: "hint", "data-testid": "pj-cl-studio-hint" }, t("pj.cl.studio.hint")),
    );
  }

  /** The state of the newest full edit of a short: progress with its stage and a cancel, the result, or what failed and a retry. */
  function studioStatus(job: JobRecord | undefined, clip: ClipProject): Node | null {
    if (!job) return null;
    if (ACTIVE_JOB.has(job.status)) {
      const percent = Math.round(job.progress * 100);
      return h(
        "div",
        { class: "stack", "data-testid": "pj-cl-studio-status" },
        progressBar(percent, t("pj.cl.studio"), job.stage),
        h("p", { class: "hint", "data-testid": "pj-cl-studio-progress", "data-status": job.status }, t("pj.cl.studio.progress", { percent, stage: stageLabel(job.stage) })),
        h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-studio-cancel", onclick: () => void hooks.run(() => api.cancelJob(job.id)) }, t("pj.cancel")),
      );
    }
    if (job.status === "done") {
      const file = typeof job.result?.file === "string" ? job.result.file : null;
      return h(
        "p",
        { class: "hint", "data-testid": "pj-cl-studio-done" },
        t("pj.cl.studio.done"),
        file ? " " : null,
        file ? freshHref(h("a", { href: api.mediaUrl(file), download: file.split("/").pop() ?? "short.mp4", "data-testid": "pj-cl-studio-download" }, t("pj.ex.download")), () => api.mediaUrl(file)) : null,
      );
    }
    if (job.status === "failed") {
      const known = STUDIO_FAILURES.includes(job.reason ?? "");
      const summary = (known ? `pj.cl.studio.fail.${job.reason}` : "pj.cl.studio.failed") as MessageKey;
      const box = failureBanner(summary, job.error, "pj-cl-studio-failed");
      box.dataset.reason = job.reason ?? "";
      box.append(h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-studio-retry", onclick: () => startStudio(clip) }, t("pj.cl.studio.retry")));
      return box;
    }
    return job.status === "canceled" ? h("p", { class: "hint", "data-testid": "pj-cl-studio-canceled" }, t("pj.cl.studio.canceled")) : null;
  }

  function paintStudio(item: Item, clip: ClipProject): void {
    if (!studioHost || item.kind !== "saved") return;
    const job = studioOn() ? studioJob(jobsNow(), item.id) : undefined;
    const shape = JSON.stringify([item.id, studioOn(), hasVideo(), isVideoShort(clip), job ? [job.id, job.status, Math.round(job.progress * 100), job.stage, job.error, job.reason] : null, getLang()]);
    if (shape === studioShape) return;
    studioShape = shape;
    const offer = studioOffer(clip);
    if (!offer) return setChildren(studioHost);
    const status = studioStatus(job, clip);
    setChildren(studioHost, h("details", { class: "sb-fold", "data-testid": "pj-cl-studio-fold", open: job !== undefined }, h("summary", {}, t("pj.cl.studio")), h("div", {}, offer, status)));
  }

  // ---- when the preview files are gone ---------------------------------------------------------------------------------------------------
  let recoveryShape = "";
  let recoveryLive: { stage: HTMLElement; time: HTMLElement; bar: BarHandle } | null = null;

  function paintRecovery(): void {
    const current = state;
    const missing = current !== null && current.project.mixProxy === null && transcriptDone();
    recovery.hidden = !missing;
    if (!current || !missing) {
      recoveryShape = "";
      return;
    }
    const working = current.jobs.find((job) => job.kind === "conform" && ACTIVE_JOB.has(job.status));
    const shape = JSON.stringify([working?.id ?? null, getLang(), current.project.durationMs]);
    if (shape !== recoveryShape) {
      recoveryShape = shape;
      if (working) {
        const bar = barOf("pj-cl-prepare-bar");
        const stage = h("b", { "data-testid": "pj-cl-prepare-stage" });
        const time = h("span", { class: "hint", "data-testid": "pj-cl-prepare-eta" });
        recoveryLive = { stage, time, bar };
        setChildren(
          recovery,
          h("b", {}, t("sb.prep.working")),
          h("div", { class: "sb-foot-row", role: "status" }, stage, time),
          bar.el,
          h("div", { class: "sb-foot-row" }, h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-prepare-cancel", onclick: () => void hooks.run(() => api.cancelJob(working.id)) }, t("pj.cancel"))),
        );
      } else {
        recoveryLive = null;
        setChildren(
          recovery,
          h("b", {}, t("sb.prep.title")),
          h("p", { class: "hint" }, t("sb.prep.body")),
          h("div", { class: "sb-foot-row" }, h("button", { type: "button", class: "btn btn-primary btn-small", "data-testid": "pj-cl-prepare", onclick: () => hooks.prepare() }, t("sh.prepare.button", { time: aboutClock(estimateConformMs(current.project.durationMs)) }))),
          h("p", { class: "hint" }, t("sb.prep.note")),
        );
      }
    }
    if (working && recoveryLive) {
      recoveryLive.stage.textContent = stageWords(working);
      recoveryLive.time.textContent = etaWords(working);
      recoveryLive.bar.set(Math.round(working.progress * 100));
    }
  }

  /** The 1 s tick that keeps the elapsed time moving while a render or the preparation runs; the server's remaining time arrives with each poll. */
  function syncTicker(): void {
    const active = jobsNow().some((job) => (job.kind === "render" || job.kind === "conform") && ACTIVE_JOB.has(job.status));
    if (active && ticker === undefined) ticker = window.setInterval(() => paint(), 1000);
    else if (!active && ticker !== undefined) {
      window.clearInterval(ticker);
      ticker = undefined;
    }
  }

  function paint(): void {
    if (disposed || !state) return;
    for (const clip of saved.clips) knownNames.set(clip.id, clip.name);
    const ready = savedLoaded && exportsLoaded;
    const list = ready ? items() : [];
    paintToolbar(list);
    autoOpen(list);
    paintRail(list);
    paintEditor(list);
    paintRecovery();
    emitOpen(list);
    syncTicker();
  }

  // ---- the transcript step: the button that writes it from here, its progress, or what went wrong -----------------------------------------------
  function paintTranscript(next: ProjectState): void {
    const { transcript: status } = next.project;
    const working = next.jobs.find((job) => ACTIVE_JOB.has(job.status) && (job.kind === "transcribe" || job.kind === "conform"));
    const lowDisk = next.disk.freeBytes !== null && next.disk.freeBytes < next.disk.minFreeBytes;
    transcribeButton.disabled = working !== undefined || lowDisk;
    const percent = working ? Math.round(working.progress * 100) : 0;
    const stageKey = working?.kind === "conform" ? "flow.prep.stage.conform" : "flow.prep.stage.transcribe";
    setChildren(
      transcribeStatus,
      working ? h("p", { class: "ws-now", "data-testid": "pj-cl-tr-working" }, `${t(stageKey)}…`) : null,
      working ? progressBar(percent, t(stageKey), working.stage) : null,
      working ? h("p", { class: "hint" }, t("flow.prep.wait")) : null,
      !working && status.status === "failed" ? failureBanner("flow.prep.failed.transcribe", status.error, "pj-cl-tr-error") : null,
    );
  }

  /** The signature of the render jobs: when it changes a render started or ended, and the export records are read again. */
  const renderSignature = (jobs: JobRecord[]): string =>
    jobs
      .filter((job) => job.kind === "render" && typeof job.params.clip === "string")
      .map((job) => `${job.id}:${job.status}`)
      .sort()
      .join("|");

  function update(next: ProjectState): void {
    state = next;
    const transcriptReady = next.project.transcript.status === "done";
    // the proposals and the words are looked at again when the transcript is new (the job just finished, or it was made again)
    const transcriptStamp = `${next.project.transcript.status}|${next.project.transcript.atMs ?? ""}`;
    const transcriptChanged = transcriptStamp !== lastTranscriptStamp;
    lastTranscriptStamp = transcriptStamp;
    suggestButton.disabled = searching() || !transcriptReady;
    paintModel();
    needTranscript.hidden = transcriptReady;
    if (!transcriptReady) {
      paintTranscript(next);
      // the language is chosen once for the whole page: show the current choice, unless the field is in use
      const fresh = hooks.languageField("pj-cl-tr-lang");
      const current = langHost.querySelector("select");
      if (current && !langHost.contains(document.activeElement) && current.value !== fresh.querySelector("select")?.value) setChildren(langHost, fresh);
    }
    if (!initialised) {
      initialised = true;
      void hooks
        .run(async () => {
          saved = await api.clips();
        })
        .finally(() => {
          savedLoaded = true;
          paint();
        });
      // a run the server started (before a refresh of the page, or in another window) shows its progress or its proposals again
      void follow();
    }
    const signature = renderSignature(next.jobs);
    if (signature !== lastRenderSignature) {
      lastRenderSignature = signature;
      void loadExports();
    }
    if (transcriptReady && transcriptChanged) {
      void loadProposals();
      void loadTranscript(transcriptStamp);
    }
    renderNotes();
    paint();
  }

  const onPageHide = (): void => {
    leaving = true;
    flushEdits();
    for (const record of [...pendingDiscards.values()]) record.toast.close();
  };
  window.addEventListener("pagehide", onPageHide);

  renderNotes();

  const el = h(
    "div",
    { class: "sb", "data-testid": "pj-clips" },
    needTranscript,
    recovery,
    h("div", { class: "sb-top" }, h("div", { class: "sb-titles" }, h("h3", {}, t("sb.title")), h("p", { class: "hint" }, t("sb.lead"))), h("div", { class: "sb-top-actions" }, suggestButton, moreMenu)),
    notesHost,
    conflictHost,
    h("div", { class: "sb-toolbar" }, h("div", { class: "sb-filters", role: "group", "aria-label": t("sb.filters") }, ...[...filterButtons.values()].map(({ button }) => button)), renderAllButton),
    h("div", { class: "sb-main" }, rail, editor),
  );

  return {
    el,
    update,
    refresh: () => {
      void loadProposals();
      void loadExports();
    },
    dispose() {
      disposed = true;
      leaving = true;
      window.clearTimeout(pollTimer);
      window.clearTimeout(exportsRetry);
      if (ticker !== undefined) window.clearInterval(ticker);
      window.removeEventListener("pagehide", onPageHide);
      flushEdits();
      for (const record of [...pendingDiscards.values()]) record.toast.close();
      openListeners.clear();
      el.replaceChildren();
    },
    onOpen(listener) {
      openListeners.add(listener);
      listener(lastOpen);
      return () => void openListeners.delete(listener);
    },
    nameOf,
  };
}

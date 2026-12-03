import { adjustClip, clipLengthMs, clipSegments, REASON_TEXT, segmentText, wordStep, type ClipProject, type ClipSuggestion } from "../../shared/clips.js";
import type { Range } from "../../shared/edl.js";
import { cleanHookText, effectsOfShort, HOOK_TEXT_MAX, hookTextOf, styleOf, type JoinTransition } from "../../shared/effects.js";
import { trimTo } from "../../shared/lexicon.js";
import { presetById } from "../../shared/presets.js";
import type { JobRecord } from "../../shared/project.js";
import type { TranscriptFile } from "../../shared/transcript.js";
import { ApiError } from "../lib/api.js";
import { h, setChildren } from "../lib/dom.js";
import type { ClipsFile, ProjectApi, ProjectState } from "../lib/project-api.js";
import type { OutdatedReason, ProposalList, ProposalsView } from "../../shared/shorts-proposals.js";
import type { ShortsRun } from "../../shared/shorts-run.js";
import { formatClock } from "../lib/time.js";
import { getLang, t, type MessageKey } from "../i18n/index.js";
import { captionStyleSelect } from "./caption-style-select.js";
import { failureBanner, progressBar, stageLabel } from "./job-status.js";
import { banner } from "./layout.js";
import { formatSelect } from "./preset-select.js";
import { NO_PREVIEW_EFFECTS, type PreviewEffects } from "./caption-overlay.js";
import type { ClipPlayback, ClipRequest } from "./stage.js";

const ACTIVE = new Set(["queued", "running"]);
/** The failure classes of the full edit that have their own sentence (`JobRecord.reason`); any other falls back to the general one. */
const STUDIO_FAILURES = ["worker_absent", "worker_died", "worker_busy", "timeout", "invalid_handoff", "render_failed", "no_output", "too_many_segments", "everything_removed", "media_failed", "clip_not_found", "no_picture", "no_audio", "not_configured"];
/** A clip is meant for a vertical feed; a recording without picture gets the audio format instead. */
const CLIP_PRESET = "vertical-1080p30";
const AUDIO_CLIP_PRESET = "audio-mp3";
const DEFAULT_CAPTIONS = "clean";

/** The longest excerpt on a card, in characters: one moment, or one excerpt of a compilation. */
const EXCERPT_CHARS = 360;
const SEGMENT_EXCERPT_CHARS = 220;
/** How often the page asks the server for the progress of a run of "Suggest shorts". */
const RUN_POLL_MS = 1200;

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
  /** Previews a short (vertical, as it will be rendered) in the browser, on the page's player: its excerpts in order with the captions and the hook card over them. */
  play: (request: ClipRequest) => void;
  /** Stops the preview that `play` started. */
  stop?: () => void;
  /** Reports the preview that plays now (null: none), at once and on every change; returns the way to stop listening. */
  onPlaying?: (listener: (clip: ClipPlayback | null) => void) => () => void;
  /** Writes the transcript from this step: the recordings first when they are not ready, as the button of the first step does. */
  transcribe: () => void;
  /** The language of the conversation, as the page's one choice for it (the same one the first step shows). */
  languageField: (testId: string) => HTMLElement;
}

export interface ClipsPanel {
  el: HTMLElement;
  /** The page's latest state: the render jobs, the transcript status and whether the media are there. */
  update(state: ProjectState): void;
  /** Looks at the server's proposals again (the Shorts step was opened): a list made for an older transcript or episode edit has been replaced by then. */
  refresh(): void;
  dispose(): void;
}

/** The newest render job of a clip. */
const clipJob = (jobs: JobRecord[], id: string): JobRecord | undefined => jobs.filter((job) => job.kind === "render" && job.params.clip === id).sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
/** The newest full edit (the studio render) of a clip. */
const studioJob = (jobs: JobRecord[], id: string): JobRecord | undefined => jobs.filter((job) => job.kind === "short-studio-render" && job.params.clip === id).sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
/** The newest rough cut of a clip. */
const cutJob = (jobs: JobRecord[], id: string): JobRecord | undefined => jobs.filter((job) => job.kind === "short-preview" && job.params.clip === id).sort((a, b) => b.createdAtMs - a.createdAtMs)[0];

/** A price in USD for the page's language: two decimals, "<0.01" for less than a cent. */
function usd(amount: number): string {
  return amount < 0.005 ? t("pj.cl.model.cheap") : new Intl.NumberFormat(getLang(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
}

/**
 * Shorts: the proposals (the rules' two or three single moments, which the server makes when the transcript is written and keeps;
 * on a priced click also the model's, with compilations of excerpts from the whole episode), a rough cut made by ffmpeg to
 * watch before deciding, approving a proposal and rendering an approved short with captions. In and out points of every excerpt
 * move word by word. The proposals are the server's: they stay on screen across refreshes, a discard persists, and a list made
 * for an older transcript or episode edit is replaced before it is shown.
 */
export function clipsPanel(api: ProjectApi, hooks: ClipsPanelHooks): ClipsPanel {
  let state: ProjectState | null = null;
  let transcript: TranscriptFile | null = null;
  let saved: ClipsFile = { schemaVersion: 1, rev: 0, updatedAtMs: 0, clips: [] };
  /** One proposal as the page shows it: which list it is from, edited on the page (moved points), and whether the episode edit since the model made it cut into it. */
  interface Entry {
    clip: ClipSuggestion;
    list: ProposalList;
    outdated: OutdatedReason | null;
  }
  let ruleEntries: Entry[] = [];
  let modelEntries: Entry[] = [];
  const entries = (): Entry[] => [...ruleEntries, ...modelEntries];
  let cards: HTMLElement[] = [];
  /** The newest run of "Suggest shorts" the server told us about: it is the server's, so it survives a refresh of the page. */
  let run: ShortsRun | null = null;
  /** What the server keeps as the proposals (null: not asked yet). */
  let view: ProposalsView | null = null;
  /** Identity of each stored list that is on the page (its cards are edited here: moved points, discarded cards); a list that is new to the page replaces its cards, the other list is left as it is. */
  const shownList: Record<ProposalList, string | null> = { rule: null, model: null };
  /** The newest run whose end was already taken into account. */
  let handledRunId: string | null = null;
  /** Orders the looks at the server's proposals: an answer that is not the newest is dropped. */
  let proposalsSeq = 0;
  /** The click is on its way to the server, before the run exists. */
  let starting = false;
  /** Why the click or the last look at the server's run failed (no run to blame). */
  let requestError: string | null = null;
  let pollTimer: number | undefined;
  let playable = false;
  /** The preview that plays on the page's player now. */
  let playing: ClipPlayback | null = null;
  let stopWatching: (() => void) | null = null;
  let initialised = false;
  let lastTranscriptStamp: string | null = null;
  let disposed = false;
  /** Saves of the approved list one after the other: each builds its new list from what the server answered to the one before, so quick changes do not collide on the revision. */
  let saving: Promise<unknown> = Promise.resolve();
  /** The effects folds the person opened: a row redraws when its short is saved, and its fold stays as they left it. */
  const openFolds = new Set<string>();

  const suggestButton = h("button", { type: "button", class: "btn btn-primary", "data-testid": "pj-cl-suggest", onclick: () => suggest(false) }, t("pj.cl.suggest"));
  // the one place the paid model is reached from: it names its price before the click, and a click is one request
  const modelButton = h("button", { type: "button", class: "btn", "data-testid": "pj-cl-model-ask", onclick: () => suggest(true) }, t("pj.cl.model.ask"));
  const modelInfo = h("div", { class: "stack", "data-testid": "pj-cl-model-info" });
  const modelHost = h("div", { class: "stack clip-model", "data-testid": "pj-cl-model" }, h("div", { class: "row" }, modelButton), modelInfo);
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
  const suggestionsHost = h("div", { class: "stack", "data-testid": "pj-cl-suggestions" });
  const conflictHost = h("div");
  const savedEmpty = h("p", { class: "hint", "data-testid": "pj-cl-saved-empty" }, t("pj.cl.savedEmpty"));
  const savedList = h("ul", { class: "clip-list" });
  const handoffNote = h("p", { class: "hint", "data-testid": "pj-cl-handoff" }, t("pj.cl.handoff"));
  const savedHost = h("div", { class: "stack", "data-testid": "pj-cl-saved" }, h("h4", {}, t("pj.cl.savedTitle")), handoffNote, savedEmpty, savedList);
  /** What a short is and what the preview shows; only for a recording with picture, where the clips become vertical videos. */
  const explain = h("p", { class: "clip-explain", "data-testid": "pj-cl-explain", hidden: true }, t("prev.cl.explain"));

  const hasVideo = (): boolean => state?.project.sources.some((source) => source.hasVideo && source.kind !== "audio") ?? false;

  // ---- previewing a stretch as a short ------------------------------------------------------------------------------------
  const previewKey = (parts: Range[]): string => parts.map((part) => `${part.s}-${part.e}`).join(",");
  const isPlaying = (key: string): boolean => playing !== null && playing.key === key;

  function paintPreview(button: HTMLElement): void {
    const on = isPlaying(button.dataset.previewKey ?? "");
    button.textContent = on ? t("prev.cl.stop") : hasVideo() ? t("prev.cl.preview") : t("pj.cl.play");
    button.dataset.state = on ? "playing" : "idle";
  }
  const paintPreviews = (): void => {
    for (const button of el.querySelectorAll<HTMLElement>("[data-preview-key]")) paintPreview(button);
  };

  function startPreview(request: ClipRequest): void {
    hooks.play(request);
    stopWatching?.();
    stopWatching =
      hooks.onPlaying?.((clip) => {
        playing = clip;
        paintPreviews();
      }) ?? null;
  }

  /** What a preview is made of at the click: the hook text, the caption preset and the effects, read from what is on screen then. */
  interface PreviewChoice {
    hook: string | null;
    captionStyle: string;
    effects: PreviewEffects;
  }
  const NO_EFFECTS_PREVIEW: PreviewEffects = NO_PREVIEW_EFFECTS;

  /**
   * The button that previews a short in the browser (no render), and stops it while it plays. A compilation plays its excerpts
   * in order. `choice` is read at the click, so a saved short's preview shows what its controls say now (saved or not yet).
   */
  function previewButton(testId: string, parts: Range[], choice: () => PreviewChoice): HTMLButtonElement {
    // only the ends go to the page's player, not the card they come from
    const segments: Range[] = parts.map((part) => ({ s: part.s, e: part.e }));
    const key = previewKey(segments);
    const button = h("button", {
      type: "button",
      class: "btn btn-small",
      "data-testid": testId,
      "data-preview-key": key,
      disabled: !playable || !transcript,
      title: playable ? undefined : t("pj.cl.noMedia"),
      onclick: () => {
        if (isPlaying(key)) return hooks.stop?.();
        const picked = choice();
        startPreview({ key, segments, words: transcript?.words ?? [], hook: picked.hook, captionStyle: picked.captionStyle === "off" ? null : picked.captionStyle, effects: picked.effects });
      },
    });
    paintPreview(button);
    return button;
  }

  // ---- the rough cut: ffmpeg joins the excerpts in the short's order -----------------------------------------------------
  /** The signature of what a cut host shows, so that a host is only redrawn when it changes (a playing video must not restart). */
  const cutSignature = (job: JobRecord | undefined): string => (job ? `${job.id}|${job.status}|${Math.round(job.progress * 100)}|${job.stage ?? ""}|${playable}` : `none|${playable}`);

  function paintCut(host: HTMLElement): void {
    const clipId = host.dataset.clip ?? "";
    // a rough cut made before the editing copies were last rebuilt may have been deleted with them: it is not shown, and can be made again
    const rebuilt = state?.project.conform.atMs ?? 0;
    const found = cutJob(state?.jobs ?? [], clipId);
    const job = found && found.createdAtMs >= rebuilt ? found : undefined;
    const signature = cutSignature(job);
    if (host.dataset.signature === signature) return;
    host.dataset.signature = signature;
    const active = job !== undefined && ACTIVE.has(job.status);
    const segments = JSON.parse(host.dataset.segments ?? "[]") as Range[];
    const make = h(
      "button",
      {
        type: "button",
        class: job?.status === "done" ? "btn btn-small" : "btn btn-small btn-primary",
        "data-testid": "pj-cl-cut",
        disabled: !playable || active,
        title: playable ? undefined : t("pj.cl.noMedia"),
        onclick: () => void hooks.run(() => api.startJob("short-preview", { clip: clipId, segments })),
      },
      job?.status === "done" ? t("pj.cl.cut.again") : t("pj.cl.cut"),
    );
    let body: Node | null = null;
    const file = typeof job?.result?.file === "string" ? job.result.file : null;
    if (job && active) {
      const percent = Math.round(job.progress * 100);
      body = h(
        "div",
        { class: "stack" },
        progressBar(percent, t("pj.cl.cut"), job.stage),
        h("p", { class: "hint", "data-testid": "pj-cl-cut-progress", "data-status": job.status }, t("pj.cl.progress", { percent, stage: stageLabel(job.stage) })),
        h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-cut-cancel", onclick: () => void hooks.run(() => api.cancelJob(job.id)) }, t("pj.cancel")),
      );
    } else if (!playable) {
      // the editing copies (and with them the rough cuts) are gone after an export under the default retention
      body = h("p", { class: "hint", "data-testid": "pj-cl-cut-nomedia" }, t("pj.cl.noMedia"));
    } else if (job?.status === "done" && file !== null) {
      // the file name is the short's id, so a new cut gets a new address and is not taken from the cache
      const src = `${api.mediaUrl(file)}&v=${encodeURIComponent(job.id)}`;
      body = job.result?.kind === "audio" ? h("audio", { controls: true, preload: "metadata", src, "data-testid": "pj-cl-cut-media" }) : h("video", { class: "clip-cut-video", controls: true, playsinline: true, preload: "metadata", src, "data-testid": "pj-cl-cut-media" });
    } else if (job?.status === "failed") body = failureBanner("pj.cl.cut.failed", job.error, "pj-cl-cut-failed");
    else if (job?.status === "canceled") body = h("p", { class: "hint", "data-testid": "pj-cl-cut-canceled" }, t("pj.cl.cut.canceled"));
    setChildren(host, h("div", { class: "row" }, make, h("span", { class: "hint" }, t("pj.cl.cut.hint"))), body);
  }

  /** A host the rough cut of one short is shown in; `paintCut` fills it, and keeps it in step with the jobs. */
  function cutHost(clip: { id: string; s: number; e: number; segments?: Range[] }): HTMLElement {
    const host = h("div", { class: "stack clip-cut", "data-testid": "pj-cl-cut-host", "data-clip": clip.id, "data-segments": JSON.stringify(clipSegments(clip).map((segment) => ({ s: segment.s, e: segment.e }))) });
    paintCut(host);
    return host;
  }
  const paintCuts = (): void => {
    for (const host of el.querySelectorAll<HTMLElement>('[data-testid="pj-cl-cut-host"]')) paintCut(host);
  };

  // ---- rendering an approved short ----------------------------------------------------------------------------------------
  /** The `effects` of the render request: the stored choices of the short, its hook text and the end card's lines. */
  const effectsParam = (clip: ClipProject): Record<string, unknown> => {
    const effects = effectsOfShort(clip, t("pj.cl.fx.endLine"));
    return { hook: effects.hook ?? false, transitions: effects.transitions, pushIn: effects.pushIn, progressBar: effects.progressBar, endCard: effects.endCard ?? false };
  };
  /** The caption preset of a saved short: the stored one, or the default (clean once there is a transcript). */
  const captionStyleOf = (clip: ClipProject): string => styleOf(clip).captions ?? (state?.project.transcript.status === "done" ? DEFAULT_CAPTIONS : "off");

  /** A compilation plays its excerpts in its own order: the render takes the list; one stretch is a range. */
  const renderRange = (clip: ClipProject): Record<string, unknown> => (clip.segments !== undefined && clip.segments.length > 1 ? { segments: clip.segments } : { range: { s: clip.s, e: clip.e } });

  /** Renders a saved short with what is stored for it: it waits for the saves in flight (a choice made a moment ago), then reads the short as the server has it. */
  function startRender(clip: ClipProject): void {
    void hooks.run(async () => {
      await saving;
      const current = saved.clips.find((item) => item.id === clip.id) ?? clip;
      const captionStyle = captionStyleOf(current);
      const video = presetById(current.preset)?.kind === "video";
      await api.startJob("render", { preset: current.preset, ...(video ? { captions: captionStyle === "off" ? false : { style: captionStyle }, effects: effectsParam(current) } : {}), ...renderRange(current), clip: current.id });
    });
  }

  /** The 3D end card switch of the full edit of each approved short: on unless the host turns it off, a choice of the next full edit. */
  const card3dChoice = new Map<string, boolean>();
  /** The full edit is offered only when the server names a renderer for it. */
  const studioOn = (): boolean => state?.settings.studioRender === true;

  function startStudio(clip: ClipProject): void {
    void hooks.run(() => api.startJob("short-studio-render", { clip: clip.id, card3d: card3dChoice.get(clip.id) ?? true }));
  }

  function jobNote(job: JobRecord): string {
    if (ACTIVE.has(job.status)) return t("pj.cl.progress", { percent: Math.round(job.progress * 100), stage: stageLabel(job.stage) });
    if (job.status === "done") return t("pj.cl.done");
    if (job.status === "failed") return t("pj.cl.failed");
    return job.status === "canceled" ? t("pj.cl.canceled") : "";
  }

  /** Keeps the render button and the status line of the proposal cards that were approved in step with the render jobs, without redrawing the cards. */
  function syncCardRenders(): void {
    const jobs = state?.jobs ?? [];
    const rendering = jobs.some((job) => job.kind === "render" && ACTIVE.has(job.status));
    for (const button of suggestionsHost.querySelectorAll<HTMLButtonElement>('button[data-testid="pj-cl-card-render"]')) {
      const clip = saved.clips.find((item) => item.id === button.dataset.clip);
      button.disabled = rendering || (clip !== undefined && presetById(clip.preset)?.kind === "video" && !hasVideo());
    }
    for (const line of suggestionsHost.querySelectorAll<HTMLElement>('[data-testid="pj-cl-card-status"]')) {
      const job = clipJob(jobs, line.dataset.clip ?? "");
      line.textContent = job ? jobNote(job) : "";
    }
  }

  const searching = (): boolean => starting || run?.status === "running";
  const transcriptDone = (): boolean => state?.project.transcript.status === "done";
  const message = (error: unknown): string => t("pj.cl.run.failed.request", { message: error instanceof ApiError ? error.code : error instanceof Error ? error.message : "?" });

  /** A moment of the past for the page's language: date and time. */
  const when = (ms: number): string => new Date(ms).toLocaleString(getLang(), { dateStyle: "medium", timeStyle: "short" });

  /** What the priced model control says before a click: the estimate of this run, whether the transcript leaves the server, or why the control is off. */
  function paintModel(): void {
    const offer = view?.model;
    const ready = view?.status === "ready" && offer !== undefined;
    modelHost.hidden = !transcriptDone() || !ready;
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
        // each list is replaced on the page only when it is new to it; the other keeps its cards (and the points the person moved)
        const rules = `${next.rules.runId ?? ""}|${next.rules.createdAtMs}`;
        const made = next.modelList;
        const model = made === null ? "" : `${made.runId ?? ""}|${made.createdAtMs}|${JSON.stringify(made.staleness)}`;
        let changed = false;
        if (rules !== shownList.rule) {
          shownList.rule = rules;
          ruleEntries = next.rules.proposals.map((clip) => ({ clip: { ...clip }, list: "rule", outdated: null }));
          changed = true;
        }
        if (model !== shownList.model) {
          shownList.model = model;
          const outdated = new Map((made?.staleness.outdated ?? []).map((item) => [item.id, item.reason]));
          modelEntries = (made?.proposals ?? []).map((clip) => ({ clip: { ...clip }, list: "model", outdated: outdated.get(clip.id) ?? null }));
          changed = true;
        }
        if (changed) {
          try {
            const words = await api.transcript();
            if (disposed || seq !== proposalsSeq) return;
            transcript = words;
          } catch {
            // the cards still show without the excerpt text
          }
        }
      }
    } catch (error) {
      if (disposed || seq !== proposalsSeq) return;
      requestError = message(error);
    }
    suggestButton.disabled = searching() || !transcriptDone();
    paintModel();
    renderSuggestions();
    // the previews of the approved shorts need the words: their rows are drawn again once they are here
    renderSaved();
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
    renderSuggestions();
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
      renderSuggestions();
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
    renderSuggestions();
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
        renderSuggestions();
      }
    })();
  }

  /** Moves the in or out point of one excerpt of a proposal by words and redraws only its card, keeping the keyboard focus on the button. */
  function nudge(index: number, segment: number, edge: "s" | "e", steps: number, focusId: string): void {
    const entry = entries()[index];
    const clip = entry?.clip;
    const old = cards[index];
    const range = clip ? clipSegments(clip)[segment] : undefined;
    if (!clip || !old || !range || !transcript) return;
    if (entry) entry.clip = adjustClip(clip, transcript.words, wordStep(range, transcript.words, edge, steps), segment);
    const next = buildCard(index);
    old.replaceWith(next);
    syncCardRenders();
    next.querySelector<HTMLElement>(`[data-testid="${focusId}"][data-seg="${segment}"]`)?.focus();
  }

  /** The line that says how long a short is and where it comes from. */
  function rangeLine(clip: ClipSuggestion, nameOf: (pid: string) => string): string {
    const parts = clipSegments(clip);
    const speakers = clip.speakers.length > 0 ? t("pj.cl.speakers", { names: clip.speakers.map(nameOf).join(", ") }) : "";
    const where = parts.length > 1 ? t("pj.cl.compilation", { count: parts.length, length: formatClock(clipLengthMs(clip)) }) : t("pj.cl.range", { start: formatClock(clip.s), end: formatClock(clip.e), length: formatClock(clip.e - clip.s) });
    return [where, speakers].filter(Boolean).join(" · ");
  }

  /** What a card shows of the approved list: whether this proposal is approved, and with which format. */
  const savedMark = (id: string): string => {
    const found = saved.clips.find((item) => item.id === id);
    return found ? `${found.id}|${found.preset}` : "";
  };

  function buildCard(index: number): HTMLElement {
    const entry = entries()[index] as Entry;
    const clip = entry.clip;
    const names = new Map((state?.project.participants ?? []).map((participant) => [participant.id, participant.name]));
    const nameOf = (pid: string): string => names.get(pid) ?? pid;
    const savedClip = saved.clips.find((item) => item.id === clip.id);
    const parts = clipSegments(clip);
    const several = parts.length > 1;
    const step = (testId: string, segment: number, edge: "s" | "e", steps: number, label: string): HTMLButtonElement => {
      const visible = steps < 0 ? t("pj.cl.wordEarlier") : t("pj.cl.wordLater");
      return h("button", { type: "button", class: "btn btn-small", "data-testid": testId, "data-seg": String(segment), "aria-label": `${visible}: ${label}`, title: label, onclick: () => nudge(index, segment, edge, steps, testId) }, visible);
    };
    const segmentBlock = (part: Range, segment: number): HTMLElement => {
      const excerpt = transcript ? segmentText(transcript.words, part, nameOf) : "";
      return h(
        "li",
        { class: "clip-seg stack", "data-testid": "pj-cl-seg", "data-start": String(part.s), "data-end": String(part.e) },
        several ? h("p", { class: "hint", "data-testid": "pj-cl-seg-range" }, t("pj.cl.excerpt", { n: segment + 1, start: formatClock(part.s), end: formatClock(part.e), length: formatClock(part.e - part.s) })) : null,
        excerpt ? h("blockquote", { class: "clip-text", "data-testid": "pj-cl-text" }, trimTo(excerpt, several ? SEGMENT_EXCERPT_CHARS : EXCERPT_CHARS)) : null,
        h(
          "div",
          { class: "row clip-nudge" },
          h("span", { class: "hint" }, t("pj.cl.in")),
          step("pj-cl-in-earlier", segment, "s", -1, t("pj.cl.inEarlier")),
          step("pj-cl-in-later", segment, "s", 1, t("pj.cl.inLater")),
          h("span", { class: "hint" }, t("pj.cl.out")),
          step("pj-cl-out-earlier", segment, "e", -1, t("pj.cl.outEarlier")),
          step("pj-cl-out-later", segment, "e", 1, t("pj.cl.outLater")),
        ),
      );
    };
    const el = h(
      "article",
      { class: "clip-card", "data-testid": "pj-cl-card", "data-id": clip.id, "data-start": String(clip.s), "data-end": String(clip.e), "data-segments": String(parts.length), "data-saved": savedMark(clip.id), "data-list": entry.list, ...(entry.outdated ? { "data-outdated": entry.outdated } : {}) },
      h("h4", {}, clip.title),
      entry.outdated ? h("p", { class: "hint clip-outdated", "data-testid": "pj-cl-outdated", "data-reason": entry.outdated }, t(`pj.cl.model.outdated.${entry.outdated}`)) : null,
      clip.hook ? h("p", { class: "clip-hook", "data-testid": "pj-cl-hook" }, `“${clip.hook}”`) : null,
      clip.why ? h("p", { class: "hint", "data-testid": "pj-cl-why" }, clip.why) : null,
      h("p", { class: "hint", "data-testid": "pj-cl-range" }, rangeLine(clip, nameOf)),
      h("ul", { class: "clip-reasons", "aria-label": t("pj.cl.why") }, ...clip.reasons.map((key) => h("li", { "data-reason": key }, REASON_TEXT[key]?.[getLang()] ?? key))),
      h("ol", { class: "clip-segs stack" }, ...parts.map(segmentBlock)),
      cutHost(clip),
      h(
        "div",
        { class: "row" },
        previewButton("pj-cl-play", parts, () => ({ hook: cleanHookText(clip.hook ?? clip.title), captionStyle: transcriptDone() ? DEFAULT_CAPTIONS : "off", effects: NO_EFFECTS_PREVIEW })),
        h("button", { type: "button", class: savedClip ? "btn btn-small" : "btn btn-small btn-primary", "data-testid": "pj-cl-save", disabled: savedClip !== undefined, onclick: () => approve(clip) }, savedClip ? t("pj.cl.savedOne") : t("pj.cl.save")),
        savedClip ? null : h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-discard", onclick: () => discard(entry.list, clip.id) }, t("pj.cl.discard")),
        savedClip
          ? h("button", { type: "button", class: "btn btn-small btn-primary", "data-testid": "pj-cl-card-render", "data-clip": savedClip.id, onclick: () => startRender(savedClip) }, t("pj.cl.render"))
          : null,
        savedClip ? h("span", { class: "hint", "data-testid": "pj-cl-card-status", "data-clip": savedClip.id }) : null,
      ),
    );
    cards[index] = el;
    return el;
  }

  /** What the model did in the finished run: used, or why it was not (the rules answered instead). */
  function modelNote(result: NonNullable<ShortsRun["result"]>): HTMLElement | null {
    if (!result.llmAsked) return null;
    const state = result.llmUsed ? "used" : "failed";
    const el = banner(result.llmUsed ? "info" : "warn", result.llmUsed ? t("pj.cl.llm.used") : `${t("pj.cl.llm.failed")} ${result.llmFailure ? t("pj.cl.llm.reason", { reason: llmReason(result.llmFailure) }) : ""}`.trim(), "pj-cl-llm-note");
    el.setAttribute("data-state", state);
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

  /** One list of proposals under its heading: the rules' (current by construction) or the model's (as it was made, with what the edit since did to it). */
  function group(list: ProposalList): HTMLElement {
    const mine = entries();
    const own = mine.filter((entry) => entry.list === list);
    const made = view?.modelList;
    const cardsOf = own.map((entry) => buildCard(mine.indexOf(entry)));
    if (list === "rule") {
      return h("section", { class: "stack clip-group", "data-testid": "pj-cl-group-rule" }, h("h4", {}, t("pj.cl.found", { count: own.length })), own.length === 0 ? h("p", { class: "hint", "data-testid": "pj-cl-none" }, t("pj.cl.none")) : null, ...cardsOf);
    }
    return h(
      "section",
      { class: "stack clip-group", "data-testid": "pj-cl-group-model" },
      h("h4", {}, t("pj.cl.model.title", { count: own.length })),
      h("p", { class: "hint", "data-testid": "pj-cl-model-made" }, t("pj.cl.model.made", { when: when(made?.createdAtMs ?? 0) })),
      staleLine(),
      own.length === 0 ? h("p", { class: "hint", "data-testid": "pj-cl-model-empty" }, t("pj.cl.model.empty")) : null,
      ...cardsOf,
    );
  }

  function renderSuggestions(): void {
    cards = [];
    const ready = view?.status === "ready" && transcriptDone();
    // the note of the model's run belongs to the list that run made; a newer list (the rules' again, a new transcript) has none
    const result = run?.status === "done" && run.result && (view?.modelList?.runId === run.id || view?.rules.runId === run.id) ? run.result : null;
    setChildren(
      suggestionsHost,
      progressBlock(),
      failureBlock(),
      result ? modelNote(result) : null,
      ready ? group("rule") : null,
      // a list that was paid for stays on the page while the transcript is made again or has failed
      view?.modelList ? group("model") : null,
    );
    syncCardRenders();
  }

  /** After the approved list changed: redraws the cards whose approved state changed and leaves the others alone, so a rough cut that plays in one of them goes on playing. */
  function refreshCards(): void {
    entries().forEach((entry, index) => {
      const old = cards[index];
      if (old && old.dataset.saved !== savedMark(entry.clip.id)) old.replaceWith(buildCard(index));
    });
    syncCardRenders();
  }

  /** Takes a proposal off the list for good: the server remembers it, so a reload does not bring it back. Nothing else is saved or deleted. */
  function discard(list: ProposalList, id: string): void {
    if (list === "rule") ruleEntries = ruleEntries.filter((item) => item.clip.id !== id);
    else modelEntries = modelEntries.filter((item) => item.clip.id !== id);
    renderSuggestions();
    void api.discardProposal(list, id).catch((error: unknown) => {
      if (disposed) return;
      requestError = message(error);
      renderSuggestions();
    });
  }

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
      if (!disposed) {
        renderSaved();
        refreshCards();
      }
    }
  }

  /** Changes the approved list: `change` gets the list as it is after the saves before it, and the result is saved on that revision. */
  function mutate(change: (clips: ClipProject[]) => ClipProject[]): Promise<void> {
    const work = saving.then(() => persist(change(saved.clips)));
    saving = work.catch(() => undefined);
    return work;
  }

  /** Changes one saved short; the server keeps it (the hook text, the effect choices, the caption preset), so a reload or another browser shows the same. */
  const patchClip = (id: string, patch: (clip: ClipProject) => ClipProject): void => void hooks.run(() => mutate((clips) => clips.map((item) => (item.id === id ? patch(item) : item))));

  /** Approving a proposal saves it with everything the caption and render stage needs: the excerpts in order, the title and the hook. */
  function approve(clip: ClipSuggestion): void {
    const preset = hasVideo() ? CLIP_PRESET : AUDIO_CLIP_PRESET;
    const parts = clipSegments(clip);
    // the hook text starts as the proposal's opening line (its title when there is none) and is the person's to change
    const hook = cleanHookText(clip.hook ?? clip.title);
    void hooks.run(() => mutate((clips) => [...clips, { id: clip.id, parentSid: api.sid, s: clip.s, e: clip.e, preset, name: clip.title, hook, ...(parts.length > 1 ? { segments: parts.map((part) => ({ s: part.s, e: part.e })) } : {}) }]));
  }

  /** One row of the approved list: its controls (redrawn when they change), the rough cut host (kept, so a playing video is not interrupted) and the render status (redrawn on every tick). */
  interface RowEntry {
    li: HTMLElement;
    head: HTMLElement;
    status: HTMLElement;
    headSignature: string;
    statusSignature: string;
  }
  const rowEntries = new Map<string, RowEntry>();

  function rowControls(clip: ClipProject): (Node | null)[] {
    const jobs = state?.jobs ?? [];
    const video = presetById(clip.preset)?.kind === "video";
    const transcriptReady = state?.project.transcript.status === "done";
    const rendering = jobs.some((job) => job.kind === "render" && ACTIVE.has(job.status));
    const several = (clip.segments?.length ?? 0) > 1;

    const preset = formatSelect("pj-cl-preset", t("pj.cl.preset"));
    for (const option of preset.options) option.disabled = option.dataset.kind === "video" && !hasVideo();
    preset.value = clip.preset;
    preset.addEventListener("change", () => patchClip(clip.id, (item) => ({ ...item, preset: preset.value })));
    const style = styleOf(clip);
    const captions = captionStyleSelect("pj-cl-captions", t("pj.cl.captions"), t("pj.cl.captions.off"));
    captions.value = captionStyleOf(clip);
    captions.disabled = !video || !transcriptReady;
    captions.addEventListener("change", () => patchClip(clip.id, (item) => ({ ...item, style: { ...styleOf(item), captions: captions.value } })));

    // the hook text: filled from the proposal, the person's to change or empty (empty: no hook card); stored with the short
    const hookText = h("input", { type: "text", class: "clip-hook-field", "data-testid": "pj-cl-hook-text", maxlength: String(HOOK_TEXT_MAX), value: hookTextOf(clip), disabled: !video, placeholder: t("pj.cl.hook.empty") });
    const hookCount = h("span", { class: "hint", "data-testid": "pj-cl-hook-count" }, t("pj.cl.hook.count", { count: hookText.value.length, max: HOOK_TEXT_MAX }));
    hookText.addEventListener("input", () => (hookCount.textContent = t("pj.cl.hook.count", { count: hookText.value.length, max: HOOK_TEXT_MAX })));
    hookText.addEventListener("change", () => patchClip(clip.id, (item) => ({ ...item, hook: cleanHookText(hookText.value) })));

    // effects of the render: a fold with a few choices, each with its default; they only apply to a video. A choice is saved with the short at once.
    const boxes = new Map<"hookCard" | "pushIn" | "progressBar" | "endCard", HTMLInputElement>();
    const check = (testId: string, label: MessageKey, key: "hookCard" | "pushIn" | "progressBar" | "endCard"): HTMLElement => {
      const box = h("input", { type: "checkbox", "data-testid": testId, disabled: !video });
      box.checked = style[key];
      box.addEventListener("change", () => patchClip(clip.id, (item) => ({ ...item, style: { ...styleOf(item), [key]: box.checked } })));
      boxes.set(key, box);
      return h("label", { class: "row" }, box, h("span", {}, t(label)));
    };
    const joins = h(
      "select",
      { "data-testid": "pj-cl-fx-transitions", disabled: !video || !several, title: several ? undefined : t("pj.cl.fx.joinsOne") },
      ...(["cut", "crossfade", "slide"] as const).map((kind) => h("option", { value: kind }, t(`pj.cl.fx.join.${kind}`))),
    );
    joins.value = style.transitions;
    joins.addEventListener("change", () => patchClip(clip.id, (item) => ({ ...item, style: { ...styleOf(item), transitions: joins.value as JoinTransition } })));
    const effects = h(
      "details",
      { class: "clip-effects", "data-testid": "pj-cl-fx", open: openFolds.has(clip.id) },
      h("summary", {}, t("pj.cl.fx.title")),
      h("p", { class: "hint", "data-testid": "pj-cl-fx-approx" }, t("pj.cl.fx.hint")),
      check("pj-cl-fx-hook", "pj.cl.fx.hook", "hookCard"),
      h("div", { class: "field" }, h("span", {}, t("pj.cl.fx.joins")), joins),
      check("pj-cl-fx-pushin", "pj.cl.fx.pushIn", "pushIn"),
      check("pj-cl-fx-progress", "pj.cl.fx.progress", "progressBar"),
      check("pj-cl-fx-endcard", "pj.cl.fx.endCard", "endCard"),
    );
    effects.addEventListener("toggle", () => (effects.open ? openFolds.add(clip.id) : openFolds.delete(clip.id)));
    /** What the controls say now (saved or not yet): the preview shows this. */
    const choice = (): PreviewChoice => {
      const hookOn = boxes.get("hookCard")?.checked ?? style.hookCard;
      const text = cleanHookText(hookText.value);
      return {
        hook: hookOn && text !== "" ? text : null,
        captionStyle: captions.value,
        effects: {
          transitions: several ? (joins.value as JoinTransition) : "cut",
          // an audio-only format has none of the effects (the render sends none)
          pushIn: video && (boxes.get("pushIn")?.checked ?? false),
          progressBar: video && (boxes.get("progressBar")?.checked ?? false),
          endCard: video && boxes.get("endCard")?.checked ? { title: clip.name.trim().slice(0, 48), line: t("pj.cl.fx.endLine") } : null,
          hookMs: 2000,
          captionPosition: null,
          accent: null,
        },
      };
    };

    const length = several ? t("pj.cl.compilation", { count: clip.segments?.length ?? 0, length: formatClock(clipLengthMs(clip)) }) : t("pj.cl.range", { start: formatClock(clip.s), end: formatClock(clip.e), length: formatClock(clip.e - clip.s) });
    return [
      h("div", { class: "row" }, h("strong", {}, clip.name), h("span", { class: "hint" }, length)),
      h("div", { class: "field" }, h("span", {}, t("pj.cl.hook.label", { max: HOOK_TEXT_MAX })), hookText, hookCount),
      h(
        "div",
        { class: "row" },
        h("div", { class: "field" }, h("span", {}, t("pj.cl.preset")), preset),
        h("div", { class: "field" }, h("span", {}, t("pj.cl.captions")), captions),
        previewButton("pj-cl-row-play", clipSegments(clip), choice),
        h(
          "button",
          {
            type: "button",
            class: "btn btn-small btn-primary",
            "data-testid": "pj-cl-render",
            disabled: rendering || (video && !hasVideo()),
            onclick: () => startRender(clip),
          },
          t("pj.cl.render"),
        ),
        h(
          "button",
          {
            type: "button",
            class: "btn btn-small",
            "data-testid": "pj-cl-delete",
            onclick: () => {
              if (confirm(t("pj.cl.deleteConfirm"))) void hooks.run(() => mutate((clips) => clips.filter((item) => item.id !== clip.id)));
            },
          },
          t("pj.cl.delete"),
        ),
      ),
      effects,
      studioOffer(clip, video),
    ];
  }

  /** The full edit of an approved short beside the render: what it is in one line, the 3D card switch, and the button. Nothing at all when the server has no renderer for it, or the project has no picture. */
  function studioOffer(clip: ClipProject, video: boolean): Node | null {
    if (!studioOn() || !video || !hasVideo()) return null;
    const busy = (state?.jobs ?? []).some((job) => job.kind === "short-studio-render" && job.params.clip === clip.id && ACTIVE.has(job.status));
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
    if (ACTIVE.has(job.status)) {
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
        file ? h("a", { href: api.mediaUrl(file), download: file.split("/").pop() ?? "short.mp4", "data-testid": "pj-cl-studio-download" }, t("pj.ex.download")) : null,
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

  function rowStatus(job: JobRecord | undefined): Node | null {
    if (job && ACTIVE.has(job.status)) {
      const percent = Math.round(job.progress * 100);
      const stage = stageLabel(job.stage);
      return h(
        "div",
        { class: "stack" },
        progressBar(percent, t("pj.cl.render"), job.stage),
        h("p", { class: "hint", "data-testid": "pj-cl-progress", "data-status": job.status }, t("pj.cl.progress", { percent, stage })),
        h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-cl-cancel", onclick: () => void hooks.run(() => api.cancelJob(job.id)) }, t("pj.cancel")),
      );
    }
    if (job?.status === "done") return h("p", { class: "hint", "data-testid": "pj-cl-done" }, t("pj.cl.done"));
    if (job?.status === "failed") return failureBanner("pj.cl.failed", job.error, "pj-cl-failed");
    if (job?.status === "canceled") return h("p", { class: "hint", "data-testid": "pj-cl-canceled" }, t("pj.cl.canceled"));
    return null;
  }

  /** The row of a saved clip, made once and brought up to date: only the part that changed is redrawn. */
  function paintRow(clip: ClipProject): HTMLElement {
    let entry = rowEntries.get(clip.id);
    if (!entry) {
      const head = h("div", { class: "stack" });
      const status = h("div");
      entry = { li: h("li", { class: "clip-row stack", "data-testid": "pj-cl-row", "data-id": clip.id }, head, cutHost(clip), status), head, status, headSignature: "", statusSignature: "" };
      rowEntries.set(clip.id, entry);
    }
    const jobs = state?.jobs ?? [];
    const headSignature = JSON.stringify([clip, jobs.some((job) => job.kind === "render" && ACTIVE.has(job.status)), jobs.some((job) => job.kind === "short-studio-render" && job.params.clip === clip.id && ACTIVE.has(job.status)), studioOn(), hasVideo(), playable, state?.project.transcript.status, transcript !== null]);
    if (entry.headSignature !== headSignature) {
      entry.headSignature = headSignature;
      // the row is redrawn when its short is saved: the keyboard focus stays on the control the person was using
      const active = document.activeElement;
      const focused = active instanceof HTMLElement && entry.head.contains(active) ? active.dataset.testid : undefined;
      setChildren(entry.head, ...rowControls(clip));
      if (focused) entry.head.querySelector<HTMLElement>(`[data-testid="${focused}"]`)?.focus();
    }
    const job = clipJob(jobs, clip.id);
    const studio = studioOn() ? studioJob(jobs, clip.id) : undefined;
    const signature = (item: JobRecord | undefined): unknown => (item ? [item.id, item.status, Math.round(item.progress * 100), item.stage, item.error, item.reason] : "none");
    const statusSignature = JSON.stringify([signature(job), signature(studio)]);
    if (entry.statusSignature !== statusSignature) {
      entry.statusSignature = statusSignature;
      setChildren(entry.status, rowStatus(job), studioStatus(studio, clip));
    }
    return entry.li;
  }

  /** Brings the approved list up to date without rebuilding the rows that did not change: a rough cut that plays in one of them goes on playing. */
  function renderSaved(): void {
    const wanted = saved.clips.map(paintRow);
    for (const id of [...rowEntries.keys()]) if (!saved.clips.some((clip) => clip.id === id)) rowEntries.delete(id);
    for (const child of [...savedList.children]) if (!wanted.includes(child as HTMLElement)) child.remove();
    wanted.forEach((li, index) => {
      if (savedList.children[index] !== li) savedList.insertBefore(li, savedList.children[index] ?? null);
    });
    savedEmpty.hidden = saved.clips.length > 0;
  }

  /** Where the transcript stands: the button that writes it from this step, its progress, or what went wrong. */
  function paintTranscript(next: ProjectState): void {
    const { transcript: status } = next.project;
    const working = next.jobs.find((job) => ACTIVE.has(job.status) && (job.kind === "transcribe" || job.kind === "conform"));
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

  function update(next: ProjectState): void {
    state = next;
    const transcriptReady = next.project.transcript.status === "done";
    // the proposals are looked at again when the transcript is new (the job just finished, or it was made again)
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
    const canPlay = next.project.mixProxy !== null;
    if (!initialised) {
      initialised = true;
      void hooks.run(async () => {
        saved = await api.clips();
        if (!disposed) renderSaved();
      });
      // a run the server started (before a refresh of the page, or in another window) shows its progress or its proposals again
      void follow();
    }
    if (transcriptReady && transcriptChanged) void loadProposals();
    if (canPlay !== playable) {
      playable = canPlay;
      renderSuggestions();
    }
    explain.hidden = !hasVideo();
    handoffNote.textContent = t(studioOn() ? "pj.cl.handoff.studio" : "pj.cl.handoff");
    paintPreviews();
    syncCardRenders();
    paintCuts();
    renderSaved();
  }

  modelHost.hidden = true;
  renderSuggestions();

  const el = h(
    "div",
    { class: "stack", "data-testid": "pj-clips" },
    explain,
    h("p", { class: "hint" }, t("pj.cl.lead")),
    needTranscript,
    h("div", { class: "row" }, suggestButton),
    modelHost,
    suggestionsHost,
    conflictHost,
    savedHost,
  );

  return {
    el,
    update,
    refresh: () => void loadProposals(),
    dispose() {
      disposed = true;
      window.clearTimeout(pollTimer);
      stopWatching?.();
      el.replaceChildren();
    },
  };
}

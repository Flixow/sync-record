import { DEFAULT_DRIFT_OPTIONS } from "../../shared/drift.js";
import { presetById } from "../../shared/presets.js";
import type { JobRecord, ProjectFile } from "../../shared/project.js";
import { ApiError, SessionApi } from "../lib/api.js";
import { h, setChildren } from "../lib/dom.js";
import { NO_LIVE_WORDS, mergeLive, type LiveHeld } from "../lib/live-words.js";
import { proxiesPending } from "../lib/proxies-pending.js";
import { SceneState } from "../lib/scene-state.js";
import { openJobsStream, sameJobStatuses, type JobsStream } from "../lib/jobs-stream.js";
import type { ExportRecord, ProjectApi, ProjectState } from "../lib/project-api.js";
import { formatBytes, formatDuration } from "../lib/storage-math.js";
import { formatNumber } from "../lib/number.js";
import { isStartOfParticipant, startNoteText } from "../lib/start-note-text.js";
import type { OpenShort, RangeTarget } from "../lib/shorts-open.js";
import { getLang, t, type MessageKey } from "../i18n/index.js";
import { clipsPanel, type ClipsPanel } from "./clips-panel.js";
import { exportPanel, type ExportPanel } from "./export-panel.js";
import { claimLinkPanel } from "./access.js";
import { failureBanner, progressBar, stageLabel } from "./job-status.js";
import { banner, card, page, scrollable } from "./layout.js";
import { suppressNativeContextMenu } from "../lib/native-menu.js";
import { episodeTimeline, type EpisodeTimeline } from "./episode-timeline.js";
import { layoutPanel, type LayoutPanel } from "./layout-panel.js";
import { sceneSources } from "./scene-sources.js";
import { publishPanel, type PublishPanel } from "./publish-panel.js";
import { jobsChipView } from "./jobs-chip.js";
import { stage, type Stage } from "./stage.js";
import { isStepId, stepTabs, type StepId } from "./steps.js";
import { transcriptPanel, type TranscriptPanel } from "./transcript-panel.js";
import { readiness } from "../lib/readiness.js";
import { liveTranscript, type LiveTranscript } from "./transcript-live.js";

const ACTIVE = new Set(["queued", "running"]);
/** Below this width the transcript goes under the step, as a section that can be folded. */
const WIDE_QUERY = "(min-width: 1000px)";
const LANGS = ["auto", "en", "pl"] as const;
type AsrLang = (typeof LANGS)[number];
const isAsrLang = (value: string | null): value is AsrLang => LANGS.some((code) => code === value);
/** Progress comes by the server's job stream; until it is up (or after it broke) the page asks every 1.5 s, and with it up only now and then, as a safety net. */
const POLL_MS = 1500;
const POLL_STREAMING_MS = 10_000;
/** A broken or refused stream is tried again at most this often. */
const STREAM_RETRY_MS = 30_000;
/** Progress that arrives by stream is painted at most this often; the page reads the whole state again only when a job starts, ends or changes status. */
const LIGHT_MS = 400;
/** The prepare step is drawn again at most this often while it works: its Cancel button is replaced with it. */
const PREPARE_REDRAW_MS = 1500;

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const key = `pj.err.${error.code}`;
    const known = ["session_not_ended", "tracks_pending", "no_tracks", "disk_low", "jobs_active", "not_prepared"];
    if (known.includes(error.code)) return t(key as "pj.err.disk_low");
    return t("err.generic", { message: error.code });
  }
  return t("err.generic", { message: error instanceof Error ? error.message : "?" });
}

const hasPictures = (project: ProjectFile): boolean => project.sources.some((source) => source.hasVideo && (source.kind === "camera" || source.kind === "screen"));
const hasAudio = (project: ProjectFile): boolean => project.sources.some((source) => source.audio !== null);

type Source = ProjectFile["sources"][number];

const trackName = (source: Source): string => `${source.participantName} · ${t(`rec.track.${source.kind}`)}${source.segment > 1 ? ` #${source.segment}` : ""}`;
const percentOf = (job: JobRecord): number => Math.round(job.progress * 100);
const progressText = (job: JobRecord): string => `${percentOf(job)}% ${stageLabel(job.stage)}`.trim();
const isClipRender = (job: JobRecord): boolean => (job.kind === "render" || job.kind === "short-studio-render") && typeof job.params.clip === "string";

/** Session storage can be off (private windows, blocked cookies): what is remembered is a convenience only. */
function recall(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // not remembered
  }
}

function driftWarnings(project: ProjectFile): HTMLElement[] {
  return project.sources
    .filter(
      (source) =>
        !source.driftApplied && Math.abs(source.driftPpm) > DEFAULT_DRIFT_OPTIONS.maxPpm && source.timelineDurationMs >= DEFAULT_DRIFT_OPTIONS.minSpanSec * 1000,
    )
    .map((source) => {
      const seconds = formatNumber((Math.abs(source.driftPpm) * source.timelineDurationMs) / 1e9, 1);
      return banner("warn", t(source.driftPpm < 0 ? "pj.drift.shorter" : "pj.drift.longer", { track: trackName(source), seconds }), "pj-drift-warning");
    });
}

/**
 * What the stage (player, timeline, cut list) is built for: the audio of the project and its length. The prepared media
 * come and go under it (after an export, prepared again) without tearing down playback position and undo history.
 */
const stageKeyOf = (project: ProjectFile): string => (project.sources.some((source) => source.audio) ? String(project.durationMs) : "");

/**
 * The project page: a workspace with the transcript always at hand in one column, and in the other the player with
 * the step the user is on: prepare the recordings, check the episode and export it, make shorts, cover and text, details.
 */
export function projectView(api: ProjectApi): { el: HTMLElement; dispose: () => void } {
  const notice = h("div", { class: "ws-notice" });
  let state: ProjectState | null = null;
  let missing = false;
  let timer: number | undefined;
  let disposed = false;

  const stepKey = `syncrecord.pj.step.${api.sid}`;
  const langKey = `syncrecord.pj.lang.${api.sid}`;
  const storedStep = recall(stepKey);
  /** The user picked a step (now or earlier in this tab): from then on the page no longer moves on by itself. */
  let stepChosen = isStepId(storedStep);
  /** The step on show, and whether the page below is built yet (the tab bar reports its first step while it is being made). */
  let shownStep: StepId = isStepId(storedStep) ? storedStep : "prepare";
  let built = false;
  const tabs = stepTabs(
    shownStep,
    (id) => {
      stepChosen = true;
      remember(stepKey, id);
    },
    (id) => {
      shownStep = id;
      if (built) {
        syncEditor();
        applyOpen();
      }
      // the episode edit may have changed since the proposals were made: the server recomputes stale ones when asked
      if (built && id === "shorts") clPanel?.refresh();
      // the same for the chapters and the draft: the chapter times of a description follow the cut as it is now
      if (built && id === "cover") pubPanel?.refresh();
    },
  );
  /** The language of the conversation: Polish on a Polish screen, otherwise detected. Remembered per project in this tab. */
  const storedLang = recall(langKey);
  let trLang: AsrLang = isAsrLang(storedLang) ? storedLang : getLang() === "pl" ? "pl" : "auto";

  const go = (id: StepId): void => {
    tabs.select(id, true);
    stepChosen = true;
    remember(stepKey, id);
  };

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setChildren(notice);
    try {
      await action();
    } catch (error) {
      const failure = banner("error", errorText(error), "pj-error");
      setChildren(notice, failure);
      failure.scrollIntoView({ block: "nearest" });
    }
    await refresh();
  };

  // The server prepares the project by itself (the audio stage, then the transcript; the video proxies are a job of their own): the page only
  // shows it, and starts a job on a click.
  async function refresh(): Promise<void> {
    window.clearTimeout(timer);
    try {
      state = await api.state();
      missing = false;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        state = null;
        missing = true;
      } else {
        setChildren(notice, banner("error", errorText(error), "pj-error"));
      }
    }
    if (disposed) return;
    render();
    if (state) openStream();
    // a project the server has not made yet (tracks still arriving) appears by itself: the page looks again until it is there
    if (missing || state?.jobs.some((job) => ACTIVE.has(job.status))) timer = window.setTimeout(() => void refresh(), stream ? POLL_STREAMING_MS : POLL_MS);
  }

  // ---- the server's job stream: progress without asking ------------------------------------------------------------------
  let stream: JobsStream | null = null;
  let streamTriedAt = 0;
  let lightTimer: number | undefined;
  let lightAt = 0;
  let prepareDrawnAt = 0;
  let syncTimer: number | undefined;
  let syncAt = 0;
  /** A change of the jobs read again by the stream asks for the state at most this often, whatever the stream sends. */
  const SYNC_MS = 1000;

  /** Opens the stream once the page has a state; a browser without EventSource, or a stream that broke, leaves the polling as it was. */
  function openStream(): void {
    if (stream || disposed || Date.now() - streamTriedAt < STREAM_RETRY_MS) return;
    streamTriedAt = Date.now();
    stream = openJobsStream(api.eventsUrl(), applyJobs, () => {
      stream = null;
      void refresh();
    });
  }

  /** The jobs of the server as the stream sends them. A job that started, ended or changed status gets the whole state read again; progress alone is only painted. */
  function applyJobs(jobs: JobRecord[]): void {
    const current = state;
    if (!current || disposed) return;
    const same = sameJobStatuses(current.jobs, jobs);
    state = { ...current, jobs };
    if (same) {
      scheduleLight();
      return;
    }
    chip.update(jobs);
    refreshSoon();
  }

  function refreshSoon(): void {
    if (syncTimer !== undefined) return;
    syncTimer = window.setTimeout(
      () => {
        syncTimer = undefined;
        syncAt = Date.now();
        void refresh();
      },
      Math.max(0, SYNC_MS - (Date.now() - syncAt)),
    );
  }

  function scheduleLight(): void {
    if (lightTimer !== undefined) return;
    lightTimer = window.setTimeout(
      () => {
        lightTimer = undefined;
        lightAt = Date.now();
        renderJobs();
      },
      Math.max(0, LIGHT_MS - (Date.now() - lightAt)),
    );
  }

  /** What follows the jobs' progress: the chip, the stage's badge and recovery bar, the board, the transcript's busy state, the step marks. */
  function renderJobs(): void {
    const current = state;
    if (!current || disposed) return;
    chip.update(current.jobs);
    stg?.update(current.jobs);
    trPanel?.update(current.jobs);
    clPanel?.update(current);
    if ((activeJob("conform") || activeJob("transcribe") || activeJob("proxies")) && Date.now() - prepareDrawnAt >= PREPARE_REDRAW_MS) renderPrepare(current);
    askLive();
    updateMarks();
  }

  // ---- the open short: the board tells the preview column and the transcript column about it -----------------------------
  let openShort: OpenShort | null = null;
  let rangeTarget: RangeTarget | null = null;
  let rangeKey = "";
  let offOpen: (() => void) | null = null;

  /** The preview column shows the open short in the Shorts step only, and the transcript marks its range there too. */
  function applyOpen(): void {
    const open = shownStep === "shorts" ? openShort : null;
    stg?.showShort(open);
    const key = open ? `${open.id}|${open.name}|${JSON.stringify(open.fragments)}` : "";
    if (key === rangeKey) return;
    rangeKey = key;
    rangeTarget = open ? { id: open.id, name: open.name, fragments: open.fragments, setEdge: (edge, atMs) => openShort?.setEdge(edge, atMs) ?? null } : null;
    trPanel?.setRangeTarget(rangeTarget);
  }

  function activeJob(kind: string): JobRecord | undefined {
    return state?.jobs.find((job) => ACTIVE.has(job.status) && job.kind === kind);
  }

  /** Prepares the preview files again (the stage's recovery block and the board's "Prepare preview"). */
  const prepareFiles = (): void => void run(() => api.startJob("conform"));
  const cancelJob = (id: string): void => void run(() => api.cancelJob(id));

  function prepare(): void {
    const current = state;
    if (!current) return;
    const { conform, transcript } = current.project;
    // the recordings are ready already (a failed or cancelled transcript, or one never started): only the transcript is left
    if (conform.status === "done" && transcript.status !== "done") void run(() => api.startJob("transcribe", { lang: trLang }));
    // the server starts the transcript after the audio stage by itself, in the language asked for here
    else void run(() => api.startJob("conform", { chain: true, lang: trLang }));
  }

  // ---- the hosts of the panels: built once for a key and only rebuilt when it changes ---------------------------------
  // They keep their player, scroll position and unsaved input across the page's status refreshes. The tab bodies hold
  // them hidden, so a panel of another step keeps running.
  const stageHost = h("div");
  const stageSection = h("div", { class: "card ws-stage", hidden: true, "data-testid": "pj-stage-card" }, stageHost);
  const trHost = h("div");
  const trEmpty = h("p", { class: "hint", "data-testid": "pj-tr-empty" }, t("flow.tr.empty"));
  const trSection = h("details", { class: "card ws-transcript", open: true, "data-testid": "pj-tr-card" }, h("summary", {}, h("h2", {}, t("pj.tr.title"))), trEmpty, trHost);
  // beside the step the transcript is a column that stays open; below it, a section the user may fold
  const wide = window.matchMedia(WIDE_QUERY);
  const keepOpen = (): void => {
    if (wide.matches) trSection.open = true;
  };
  wide.addEventListener("change", keepOpen);
  trSection.addEventListener("toggle", keepOpen);

  // step 1
  const prepHost = h("div", { class: "stack" });
  // step 2
  // the timeline is docked under the player and the inspector (see `syncEditor`); what it says about the selected stretch goes into the inspector
  const tlHost = h("div");
  const tlDock = h("section", { class: "card ws-dock", hidden: true, "aria-label": t("nle.timeline"), "data-testid": "pj-tl-section" }, tlHost);
  const tlInspectHost = h("div");
  const tlHelpHost = h("div");
  /** There is a timeline to show (the project has sound); the dock is only shown with the episode step. */
  let timelineReady = false;
  const layHost = h("div");
  const laySection = h("details", { class: "ws-fold", hidden: true, "data-testid": "pj-lay-section" }, h("summary", {}, t("flow.ep.layout")), layHost);
  const exHost = h("div");
  const exSection = h("details", { class: "ws-fold", hidden: true, "data-testid": "pj-ex-section" }, h("summary", {}, t("flow.ep.settings")), exHost);
  const filesHost = h("div");
  const epGuide = h("p", { class: "ws-guide", "data-testid": "pj-ep-guide" });
  const playButton = h("button", { type: "button", class: "btn btn-primary btn-large", "data-testid": "pj-ep-play", onclick: () => stg?.playFromStart() }, t("flow.ep.play"));
  const exportButton = h(
    "button",
    {
      type: "button",
      class: "btn btn-primary btn-large",
      "data-testid": "pj-ep-export",
      onclick: () => {
        // a value of the form out of range is shown there: open the settings so the user sees which
        if (exPanel && !exPanel.start()) exSection.open = true;
      },
    },
    t("flow.ep.exportVideo"),
  );
  const prepareAgain = h("button", { type: "button", class: "btn btn-small", hidden: true, "data-testid": "pj-ep-prepare", onclick: () => void run(() => api.startJob("conform")) }, t("flow.ep.prepareAgain"));
  const epNotes = h("div", { class: "stack" });
  const epNoPicture = banner("info", t("flow.ep.noPicture"), "pj-ep-nopicture");
  const epBody = h(
    "div",
    { class: "stack", hidden: true, "data-testid": "pj-ep-body" },
    epGuide,
    h("div", { class: "row ws-actions" }, playButton, exportButton, prepareAgain),
    epNotes,
    epNoPicture,
    tlInspectHost,
    filesHost,
    laySection,
    exSection,
    tlHelpHost,
  );
  // step 3 and 4
  const clHost = h("div");
  const clSection = h("div", { hidden: true, "data-testid": "pj-cl-section" }, clHost);
  const pubHost = h("div");
  const pubSection = h("div", { hidden: true, "data-testid": "pj-pub-section" }, pubHost);
  // step 5
  const detHost = h("div", { class: "stack" });

  /** What a step that needs the prepared episode shows until there is one. */
  const needPrepare = (id: string): HTMLElement =>
    h(
      "div",
      { class: "stack", "data-testid": `pj-need-${id}` },
      h("p", { class: "ws-guide" }, t("flow.needPrepare")),
      h("div", { class: "row" }, h("button", { type: "button", class: "btn", onclick: () => go("prepare") }, t("flow.goPrepare"))),
    );
  const needEpisode = needPrepare("episode");
  const needShorts = needPrepare("shorts");
  const needCover = needPrepare("cover");

  const shortsBody = h("div", { class: "stack", hidden: true, "data-testid": "pj-sh-body" }, h("p", { class: "ws-guide" }, t("flow.sh.guide")), clSection);
  const coverBody = h("div", { class: "stack", hidden: true, "data-testid": "pj-cv-body" }, h("p", { class: "ws-guide" }, t("flow.cv.guide")), pubSection);
  setChildren(tabs.panel("prepare"), prepHost);
  setChildren(tabs.panel("episode"), needEpisode, epBody);
  setChildren(tabs.panel("shorts"), needShorts, shortsBody);
  setChildren(tabs.panel("cover"), needCover, coverBody);
  setChildren(tabs.panel("details"), detHost, h("section", { class: "stack" }, h("h3", {}, t("pj.access.title")), h("p", { class: "hint" }, t("flow.det.accessHint")), claimLinkPanel(new SessionApi(api.sid, api.token))));

  let stg: Stage | null = null;
  let stgKey = "";
  let trPanel: TranscriptPanel | null = null;
  /** The read-only transcript that fills in while the job runs; the finished transcript's panel replaces it. */
  let trLive: LiveTranscript | null = null;
  /** The retry button of the failed-transcript notice: its enabled state follows the jobs on every look, not only when it is built. */
  let trRetry: HTMLButtonElement | null = null;
  let trKey = "";
  let trRetryTimer: number | undefined;
  /** The layout of the program: one scene state edited by the layout fold and by the timeline. */
  interface LayoutBoard {
    state: SceneState;
    panel: LayoutPanel;
    timeline: EpisodeTimeline | null;
  }
  let lay: LayoutBoard | null = null;
  let layKey = "";
  let audioTimeline: EpisodeTimeline | null = null;
  let audioKey = "";

  /** The words of the transcript: the cut handles of the timeline snap to their edges. */
  let transcriptWords: { s: number; e: number }[] = [];
  function setTranscriptWords(words: { s: number; e: number }[]): void {
    transcriptWords = words;
    lay?.timeline?.setWords(words);
    audioTimeline?.setWords(words);
  }

  function disposeBoard(board: LayoutBoard | null): void {
    board?.timeline?.dispose();
    board?.panel.dispose();
    board?.state.dispose();
  }
  let exPanel: ExportPanel | null = null;
  let clPanel: ClipsPanel | null = null;
  let pubPanel: PublishPanel | null = null;
  /** The finished exports (reported by the export panel): they say which steps have a result. */
  let exportList: ExportRecord[] = [];

  /** The preparation that finished is the one the cut list was last read after: the server writes the automatic trim at its end. */
  let pulledAt: number | null = null;
  function pullTrim(project: ProjectFile): void {
    const mine = stg;
    if (!mine || project.conform.status !== "done" || project.conform.atMs === pulledAt) return;
    pulledAt = project.conform.atMs;
    void mine.edit.pull().catch(() => undefined);
  }

  /** Builds, replaces or drops the stage for the project's current media; the panels that follow it are rebuilt after it. */
  function syncStage(project: ProjectFile): void {
    const key = stageKeyOf(project);
    if (key === stgKey) return;
    stgKey = key;
    const old = stg;
    const oldLayout = lay;
    stg = null;
    trPanel?.dispose();
    trPanel = null;
    trLive?.dispose();
    trLive = null;
    trKey = "";
    trEmpty.hidden = false;
    lay = null;
    layKey = "";
    audioTimeline?.dispose();
    audioTimeline = null;
    audioKey = "";
    setChildren(trHost);
    setChildren(layHost);
    setChildren(tlHost);
    setChildren(tlInspectHost);
    setChildren(tlHelpHost);
    setTimelineReady(false);
    stageSection.hidden = true;
    void (async () => {
      // the new stage reads the saved cut list: let the old one finish saving it first
      await Promise.allSettled([old?.flush(), oldLayout?.state.flush()]);
      disposeBoard(oldLayout);
      old?.dispose();
      setChildren(stageHost);
      if (!key) return;
      try {
        const saved = await api.edl();
        if (disposed || stgKey !== key || !state) return;
        stg = stage(api, state.project, saved, { prepare: prepareFiles, cancel: cancelJob });
        stg.update(state.jobs);
        setChildren(stageHost, stg.el);
        stageSection.hidden = false;
        applyOpen();
        syncPanels(state);
      } catch (error) {
        stgKey = "";
        setChildren(notice, banner("error", errorText(error), "pj-error"));
      }
    })();
  }

  function setTimelineReady(ready: boolean): void {
    timelineReady = ready;
    syncEditor();
  }

  /**
   * The episode step is an editor: the player and the inspector side by side on top, the timeline docked full width under
   * them, the page itself not scrolling. The other steps are ordinary pages. Narrow or low windows keep the plain flow.
   */
  function syncEditor(): void {
    const editing = shownStep === "episode" && timelineReady;
    tlDock.hidden = !editing;
    // the episode step with a timeline is the editor proper (the native context menu stays off there only)
    workspace.classList.toggle("ws-nle", editing);
    // one shell for every step: the CSS keeps the header and the step bar where they are and only changes the columns below them
    el.classList.add("shell-editor");
    el.dataset.step = shownStep;
  }

  /** The live transcript asks for what is new at most this often, and only while the tab is shown. */
  const LIVE_EVERY_MS = 2500;
  let liveAskedAt = 0;
  let liveAsking = false;
  let liveTimer: number | undefined;
  /** The words of the running job the page holds: each look asks only for the ones after them. */
  let liveHeld: LiveHeld = NO_LIVE_WORDS;
  const tabShown = (): boolean => document.visibilityState === "visible";

  function askLive(): void {
    const mine = trLive;
    if (!mine || liveAsking || !tabShown() || Date.now() - liveAskedAt < LIVE_EVERY_MS) return;
    liveAsking = true;
    liveAskedAt = Date.now();
    void api
      .transcriptPartial(liveHeld.words.length)
      .then((file) => {
        if (disposed || trLive !== mine) return;
        const merged = mergeLive(liveHeld, file);
        liveHeld = merged.held;
        // not the continuation of what is held (another run): the held words are dropped and the whole list is asked for right away
        if (!merged.continued) liveAskedAt = 0;
        else mine.update({ ...file, words: liveHeld.words });
      })
      .catch(() => undefined) // none yet (the job has not written one) or just finished: the next look decides
      .finally(() => {
        liveAsking = false;
        scheduleLive();
      });
  }

  /** The next look, 2.5 s after the last; none while the tab is hidden (it asks once when the tab is shown again). */
  function scheduleLive(): void {
    window.clearTimeout(liveTimer);
    liveTimer = undefined;
    if (!trLive || disposed || !tabShown()) return;
    liveTimer = window.setTimeout(askLive, Math.max(0, LIVE_EVERY_MS - (Date.now() - liveAskedAt)));
  }

  const onTabShown = (): void => {
    if (!tabShown() || !trLive) return;
    liveAskedAt = 0;
    askLive();
  };
  document.addEventListener("visibilitychange", onTabShown);

  function syncTranscript(current: ProjectState): void {
    const { project, jobs } = current;
    const running = stg !== null && project.transcript.status === "running";
    const key = stg && project.transcript.status === "done" ? `${stgKey}|${project.transcript.atMs}` : running ? `${stgKey}|live` : stg && project.transcript.status === "failed" ? `${stgKey}|failed|${project.transcript.atMs}` : "";
    if (key === trKey) {
      trPanel?.update(jobs);
      if (trRetry) trRetry.disabled = jobs.some((job) => ACTIVE.has(job.status));
      askLive();
      return;
    }
    trKey = key;
    window.clearTimeout(trRetryTimer);
    trRetry = null;
    trPanel?.dispose();
    trPanel = null;
    trLive?.dispose();
    trLive = null;
    setTranscriptWords([]);
    trEmpty.hidden = false;
    setChildren(trHost);
    if (!key || !stg) return;
    const mine = stg;
    if (running) {
      trLive = liveTranscript(mine);
      liveHeld = NO_LIVE_WORDS;
      trEmpty.hidden = true;
      setChildren(trHost, trLive.el);
      liveAskedAt = 0;
      askLive();
      return;
    }
    if (project.transcript.status === "failed") {
      // the editor does not wait for the transcript, so its failure is told here, where the words would be
      trEmpty.hidden = true;
      const retry = h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-tr-retry", disabled: current.jobs.some((job) => ACTIVE.has(job.status)), onclick: () => void run(() => api.startJob("transcribe", { lang: trLang })) }, t("flow.tr.retry"));
      trRetry = retry;
      setChildren(
        trHost,
        h(
          "div",
          { class: "stack" },
          failureBanner("flow.tr.failed", project.transcript.error, "pj-tr-failed"),
          h("div", { class: "row" }, retry),
        ),
      );
      return;
    }
    loadTranscript(key, mine, project);
  }

  /** The failed fetch of the transcript is tried once more by itself after this long (the button asks again at any time). */
  const TR_RETRY_MS = 5000;

  /**
   * Fetches the finished transcript for the panel. The outcomes are told apart: while the request is out the panel says it is loading
   * (not "not written yet"), when it fails the panel says the transcript exists but could not be read, and the failure is tried once more
   * after `TR_RETRY_MS` and then on the button, never left as an empty panel.
   */
  function loadTranscript(key: string, mine: Stage, project: ProjectFile, retried = false): void {
    window.clearTimeout(trRetryTimer);
    trEmpty.hidden = true;
    setChildren(trHost, h("p", { class: "hint", role: "status", "data-testid": "pj-tr-loading" }, t("pj.tr.loading")));
    void api
      .transcript()
      .then((file) => {
        if (disposed || trKey !== key || stg !== mine) return;
        trPanel = transcriptPanel(api, mine, project, file, { run });
        if (rangeTarget) trPanel.setRangeTarget(rangeTarget);
        setTranscriptWords(file.words);
        trEmpty.hidden = true;
        setChildren(trHost, trPanel.el);
        trPanel.update(state?.jobs ?? []);
      })
      .catch((error) => {
        if (disposed || trKey !== key || stg !== mine) return;
        const again = (): void => loadTranscript(key, mine, project, true);
        setChildren(
          trHost,
          h(
            "div",
            { class: "stack" },
            h("div", { class: "banner banner-warn", role: "status", "data-testid": "pj-tr-load-failed" }, t("pj.tr.loadFailed"), h("span", { class: "hint" }, ` ${errorText(error)}`)),
            h("div", { class: "row" }, h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-tr-retry", onclick: again }, t("pj.tr.loadRetry"))),
          ),
        );
        if (!retried) trRetryTimer = window.setTimeout(again, TR_RETRY_MS);
      });
  }

  function syncLayout(project: ProjectFile): void {
    // the pictures come from the prepared media: the preview is rebuilt when those are made again or removed
    const picturesComing = proxiesPending(project, state?.jobs ?? []);
    const key = stg && hasPictures(project) ? `${stgKey}|${project.conform.atMs}|${picturesComing ? "wait" : project.proxies?.atMs ?? ""}|${project.sources.map((source) => (source.video ? 1 : 0)).join("")}` : "";
    laySection.hidden = key === "";
    if (key === layKey) return;
    layKey = key;
    const old = lay;
    lay = null;
    setChildren(layHost);
    setChildren(tlHost);
    setChildren(tlInspectHost);
    setChildren(tlHelpHost);
    if (!key || !stg) {
      disposeBoard(old);
      return;
    }
    const mine = stg;
    void (async () => {
      // the new panel reads the saved layout: let the old one finish saving it first
      await old?.state.flush().catch(() => undefined);
      disposeBoard(old);
      try {
        const file = await api.scenes();
        if (disposed || layKey !== key || stg !== mine || !state) return;
        const scenes = new SceneState(api, file);
        const panel = layoutPanel(api, mine, state.project, scenes, state.settings, picturesComing);
        const board: LayoutBoard = { state: scenes, panel, timeline: null };
        board.timeline = episodeTimeline(api, mine, state.project, { state: scenes, sources: sceneSources(api, state.project, scenes.sources) });
        board.timeline.setWords(transcriptWords);
        lay = board;
        setChildren(layHost, panel.el);
        setChildren(tlHost, board.timeline.el);
        setChildren(tlInspectHost, board.timeline.inspector);
        setChildren(tlHelpHost, board.timeline.help);
        setTimelineReady(true);
      } catch (error) {
        setChildren(layHost, banner("error", errorText(error), "pj-lay-error"));
      }
    })();
  }

  function syncAudioTimeline(project: ProjectFile): void {
    const key = stg && !hasPictures(project) && hasAudio(project) ? stgKey : "";
    if (key === audioKey) return;
    audioKey = key;
    audioTimeline?.dispose();
    audioTimeline = null;
    setChildren(tlHost);
    setChildren(tlInspectHost);
    setChildren(tlHelpHost);
    setTimelineReady(key !== "");
    if (!key || !stg) return;
    audioTimeline = episodeTimeline(api, stg, project, null);
    audioTimeline.setWords(transcriptWords);
    setChildren(tlHost, audioTimeline.el);
    setChildren(tlInspectHost, audioTimeline.inspector);
    setChildren(tlHelpHost, audioTimeline.help);
  }

  function syncExport(current: ProjectState): void {
    const exportable = hasAudio(current.project);
    exSection.hidden = !exportable;
    if (!exportable) return;
    if (!exPanel) {
      exPanel = exportPanel(api, {
        run,
        onList: (records) => {
          exportList = records;
          updateMarks();
        },
        onFormat: (kind) => {
          exportButton.textContent = t(kind === "video" ? "flow.ep.exportVideo" : "flow.ep.exportAudio");
        },
      });
      setChildren(exHost, exPanel.el);
      setChildren(filesHost, exPanel.files);
    }
    exPanel.update(current);
  }

  /** Clips and publishing sit beside the export: they need the audio and use the same render queue. */
  function syncPublishing(current: ProjectState): void {
    const available = hasAudio(current.project);
    clSection.hidden = !available;
    pubSection.hidden = !available;
    if (!available) return;
    if (!clPanel) {
      clPanel = clipsPanel(api, { run, transcribe: prepare, languageField, prepare: prepareFiles });
      offOpen = clPanel.onOpen((open) => {
        openShort = open;
        applyOpen();
      });
      setChildren(clHost, clPanel.el);
    }
    if (!pubPanel) {
      pubPanel = publishPanel(api, { run });
      setChildren(pubHost, pubPanel.el);
    }
    clPanel.update(current);
    pubPanel.update(current);
  }

  // ---- step 1: prepare ---------------------------------------------------------------------------------------------------
  const pill = (status: string, label: string, testId: string): HTMLElement =>
    h("span", { class: `pill pill-${status === "done" ? "ok" : status === "failed" ? "failed" : "pending"}`, "data-testid": testId, "data-status": status }, label);

  function languageField(testId: string): HTMLElement {
    const select = h(
      "select",
      {
        "data-testid": testId,
        "aria-label": t("flow.prep.lang"),
        onchange: () => {
          trLang = select.value as AsrLang;
          remember(langKey, trLang);
        },
      },
      ...LANGS.map((code) => h("option", { value: code, selected: code === trLang }, t(`flow.lang.${code}`))),
    );
    return h("div", { class: "field" }, h("span", {}, t("flow.prep.lang")), select);
  }

  function renderPrepare(current: ProjectState): void {
    prepareDrawnAt = Date.now();
    const { project, disk } = current;
    const { conform, transcript } = project;
    const conformJob = activeJob("conform");
    const transcribeJob = activeJob("transcribe");
    const job = conformJob ?? transcribeJob;
    const lowDisk = disk.freeBytes !== null && disk.freeBytes < disk.minFreeBytes;
    const ready = readiness(project, current.outputs);
    const failed = !job && (conform.status === "failed" || transcript.status === "failed");
    const stageKey: MessageKey = conformJob ? "flow.prep.stage.conform" : "flow.prep.stage.transcribe";
    // the video proxies are a stage of their own after the audio; a project prepared before the split has none: its conform made them
    const proxies = hasPictures(project) ? { status: project.proxies?.status ?? conform.status, error: project.proxies?.error ?? null, own: project.proxies !== undefined } : null;

    let action: HTMLElement | null;
    if (job) {
      const testPrefix = conformJob ? "pj-" : "pj-tr-";
      action = h(
        "div",
        { class: "stack" },
        h("p", { class: "ws-now" }, `${t(stageKey)}…`),
        progressBar(percentOf(job), t(stageKey), job.stage),
        h("p", { class: "hint", "data-testid": `${testPrefix}progress` }, progressText(job)),
        h("p", { class: "hint" }, t("flow.prep.wait")),
        h(
          "button",
          {
            type: "button",
            class: "btn btn-small",
            "data-testid": `${testPrefix}cancel`,
            onclick: () => void run(() => api.cancelJob(job.id)),
          },
          t("pj.cancel"),
        ),
      );
    } else if (ready.missing.length > 0) {
      // both jobs ended, but the server did not find what they should have made: not "ready", and nothing starts by itself
      const what = ready.missing.map((output) => t(`flow.prep.missing.${output}`)).join(t("flow.prep.missing.and"));
      // only the transcript is gone: writing it again is the fix, not preparing the recordings again
      const text = ready.missing.length === 1 && ready.missing[0] === "transcript" ? t("flow.prep.outputsMissingTranscript") : t("flow.prep.outputsMissing", { what });
      action = banner("warn", text, "pj-outputs-missing");
    } else if (ready.ready) {
      action = h("div", { class: "stack" }, banner("ok", t("flow.prep.doneTitle"), "pj-prepare-done"), h("div", { class: "row" }, h("button", { type: "button", class: "btn btn-primary btn-large", "data-testid": "pj-prepare-next", onclick: () => go("episode") }, t("flow.prep.next"))));
    } else {
      action = h(
        "div",
        { class: "stack" },
        h("div", { class: "row ws-actions" }, transcript.status === "done" ? null : languageField("pj-tr-lang"), h("button", { type: "button", class: "btn btn-primary btn-large", "data-testid": "pj-prepare", disabled: lowDisk, onclick: () => prepare() }, failed ? t("flow.prep.retry") : t("flow.prep.button"))),
        h("p", { class: "hint" }, t("flow.prep.hint")),
      );
    }

    setChildren(
      prepHost,
      h("p", { class: "ws-guide" }, t("flow.prep.lead")),
      h(
        "ul",
        { class: "plain-list ws-checks" },
        h("li", {}, h("span", {}, t("flow.prep.stage.conform")), pill(conform.status, t(`flow.prep.state.${conform.status}`), "pj-conform-status")),
        h("li", {}, h("span", {}, t("flow.prep.stage.transcribe")), pill(transcript.status, t(`flow.prep.state.${transcript.status}`), "pj-tr-status")),
        proxies ? h("li", {}, h("span", {}, t("flow.prep.stage.proxies")), pill(proxies.status, t(`flow.prep.state.${proxies.status}`), "pj-proxies-status")) : null,
      ),
      action,
      conform.error ? failureBanner("flow.prep.failed.conform", conform.error, "pj-conform-error") : null,
      transcript.error ? failureBanner("flow.prep.failed.transcribe", transcript.error, "pj-tr-error") : null,
      proxies?.own && proxies.status === "failed"
        ? h(
            "div",
            { class: "stack" },
            failureBanner("flow.prep.failed.proxies", proxies.error, "pj-proxies-error"),
            h("div", { class: "row" }, h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-proxies-retry", disabled: lowDisk || current.jobs.some((item) => ACTIVE.has(item.status)), onclick: () => void run(() => api.startJob("proxies")) }, t("flow.prep.retry"))),
          )
        : null,
      lowDisk ? banner("warn", t("pj.err.disk_low"), "pj-disk-low") : null,
    );
  }

  // ---- step 2: the episode -----------------------------------------------------------------------------------------------
  function renderEpisode(current: ProjectState): void {
    const { project, jobs, disk } = current;
    const pictures = hasPictures(project);
    const playable = stg !== null && project.mixProxy !== null;
    const rendering = jobs.some((job) => job.kind === "render" && ACTIVE.has(job.status));
    const lowDisk = disk.freeBytes !== null && disk.freeBytes < disk.minFreeBytes;
    epGuide.textContent = t(pictures ? "flow.ep.guide" : "flow.ep.guideAudio");
    epNoPicture.hidden = pictures;
    playButton.disabled = !playable;
    exportButton.disabled = rendering || lowDisk || !hasAudio(project);
    prepareAgain.hidden = playable || stg === null || jobs.some((job) => ACTIVE.has(job.status));
    setChildren(
      epNotes,
      playable ? null : h("p", { class: "hint", "data-testid": "pj-ep-nofiles" }, t("flow.ep.noFiles")),
      rendering ? h("p", { class: "hint", "data-testid": "pj-ep-busy" }, t("flow.ep.busy")) : null,
      lowDisk ? banner("warn", t("pj.err.disk_low"), "pj-ep-disk-low") : null,
    );
  }

  // ---- step 5: details ---------------------------------------------------------------------------------------------------
  function renderDetails(current: ProjectState): void {
    const { project, disk } = current;
    const { conform, transcript } = project;
    const busy = current.jobs.some((job) => ACTIVE.has(job.status));
    const lowDisk = disk.freeBytes !== null && disk.freeBytes < disk.minFreeBytes;
    const ready = conform.status === "done" && hasAudio(project);
    const rows = project.sources.map((source) =>
      h(
        "tr",
        { "data-testid": `pj-source-${source.id}` },
        h("td", {}, trackName(source)),
        h(
          "td",
          { class: "num" },
          `${formatNumber(source.offsetMs / 1000, 2)} s`,
          ...(project.startNotes ?? [])
            .filter((note) => note.trackId === source.id)
            .map((note) => h("div", { class: "hint start-note", "data-testid": isStartOfParticipant(note) ? `pj-start-note-${note.participantId}` : `pj-segment-note-${note.trackId}` }, startNoteText(note))),
        ),
        h("td", { class: "num" }, formatDuration(source.timelineDurationMs / 1000)),
        h("td", { class: "num" }, `${source.driftPpm >= 0 ? "+" : ""}${formatNumber(source.driftPpm, 0)} ppm ${source.driftApplied ? t("pj.drift.corrected") : t("pj.drift.kept")}`),
      ),
    );
    const confirmed = (message: MessageKey, scope: "proxies" | "all"): void => {
      if (confirm(t(message))) void run(() => api.dropCache(scope));
    };
    setChildren(
      detHost,
      h("p", { class: "ws-guide" }, t("flow.det.lead")),
      h(
        "section",
        { class: "stack" },
        h("h3", {}, t("flow.det.tracks")),
        h("p", { class: "hint" }, t("flow.det.sync")),
        scrollable(
          h(
            "table",
            { class: "data-table", "data-testid": "pj-sources" },
            h("thead", {}, h("tr", {}, h("th", {}, t("pj.col.track")), h("th", {}, t("pj.col.start")), h("th", {}, t("pj.col.length")), h("th", {}, t("flow.det.col.speed")))),
            h("tbody", {}, ...rows),
          ),
        ),
        ...driftWarnings(project),
        h("p", { class: "hint" }, t("pj.duration", { time: formatDuration(project.durationMs / 1000) })),
      ),
      h(
        "section",
        { class: "stack" },
        h("h3", {}, t("flow.det.files")),
        h("p", { class: "hint" }, t("flow.det.filesHint")),
        h("div", { class: "row" }, h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-prepare-again", disabled: busy || lowDisk, onclick: () => void run(() => api.startJob("conform")) }, conform.status === "done" ? t("flow.det.prepareAgain") : t("flow.det.prepare"))),
        h(
          "div",
          { class: "row" },
          languageField("pj-tr-lang-again"),
          h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-tr-start", disabled: !ready || busy || lowDisk, onclick: () => void run(() => api.startJob("transcribe", { lang: trLang })) }, transcript.status === "done" ? t("pj.tr.again") : t("pj.tr.start")),
        ),
        ready ? null : h("p", { class: "hint" }, t("pj.tr.needMedia")),
        h("p", { class: "hint" }, t("pj.tr.hint")),
        conform.status === "done" || project.sources.some((source) => source.audio || source.video)
          ? h(
              "div",
              { class: "row" },
              h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-drop-proxies", disabled: busy, onclick: () => confirmed("pj.drop.proxiesConfirm", "proxies") }, t("flow.det.dropPreview")),
              h("button", { type: "button", class: "btn btn-small", "data-testid": "pj-drop-all", disabled: busy, onclick: () => confirmed("pj.drop.allConfirm", "all") }, t("flow.det.dropAll")),
            )
          : null,
        disk.freeBytes !== null ? h("p", { class: "hint", "data-testid": "pj-disk" }, t("pj.disk", { free: formatBytes(disk.freeBytes), min: formatBytes(disk.minFreeBytes) })) : null,
        h("p", { class: "hint" }, t("pj.retention")),
      ),
    );
  }

  // ---- the step bar and the lead sentence --------------------------------------------------------------------------------
  const lead = h("p", { class: "lead ws-lead", "data-testid": "pj-lead" });

  function updateMarks(): void {
    const current = state;
    if (!current) return;
    const { project, jobs } = current;
    const working = (match: (job: JobRecord) => boolean): boolean => jobs.some((job) => ACTIVE.has(job.status) && match(job));
    const clipJobs = new Set(jobs.filter(isClipRender).map((job) => job.id));
    const preparing = working((job) => job.kind === "conform" || job.kind === "transcribe");
    tabs.setMark("prepare", preparing ? "working" : readiness(project, current.outputs).ready ? "done" : "todo");
    // the episode is exported as video, or as audio when the project has no picture; a clip render is a short, not the episode
    const episodeDone = exportList.some((record) => presetById(record.preset) !== null && !clipJobs.has(record.id));
    tabs.setMark("episode", working((job) => job.kind === "render" && !isClipRender(job)) ? "working" : episodeDone ? "done" : "todo");
    tabs.setMark("shorts", working(isClipRender) ? "working" : exportList.some((record) => clipJobs.has(record.id)) ? "done" : "todo");
    tabs.setMark("cover", working((job) => job.kind === "thumbnail" || job.kind === "thumbnail-previews") ? "working" : exportList.some((record) => record.preset.startsWith("thumbnail-")) ? "done" : "todo");
  }

  function syncPanels(current: ProjectState): void {
    syncTranscript(current);
    syncLayout(current.project);
    syncAudioTimeline(current.project);
    renderEpisode(current);
  }

  // ---- the page ----------------------------------------------------------------------------------------------------------
  const noneHost = h("div", { class: "stack" });
  const noneCard = card(null, noneHost);
  const workspace = h(
    "div",
    { class: "ws", hidden: true },
    trSection,
    h("div", { class: "ws-main" }, stageSection, h("section", { class: "card ws-body", "aria-label": t("nle.inspector"), "data-testid": "pj-inspector" }, tabs.panels)),
    tlDock,
  );
  // the editor (episode step) never shows the browser's own menu; its own menu opens where it has one, editable fields keep theirs
  suppressNativeContextMenu(workspace, () => workspace.classList.contains("ws-nle"));
  // the sound of the player was mixed from other levels than the project has now: one click rebuilds it (opening a page never starts a job)
  const staleHost = h("div", { class: "ws-notice" });
  const chip = jobsChipView({ nameOf: (id) => clPanel?.nameOf(id), cancel: cancelJob });
  const stepBar = h("div", { class: "card ws-steps", hidden: true }, tabs.bar, chip.el);

  function renderStale(current: ProjectState): void {
    const rebuilding = current.jobs.some((job) => ACTIVE.has(job.status) && job.kind === "conform");
    const lowDisk = current.disk.freeBytes !== null && current.disk.freeBytes < current.disk.minFreeBytes;
    if (!current.mixStale || rebuilding) {
      setChildren(staleHost);
      return;
    }
    setChildren(
      staleHost,
      h(
        "div",
        { class: "banner banner-warn row", role: "status", "data-testid": "pj-mix-stale" },
        h("span", {}, t("pj.mixStale")),
        h("button", { type: "button", class: "btn btn-small", disabled: lowDisk, "data-testid": "pj-mix-rebuild", onclick: () => void run(() => api.startJob("conform")) }, t("pj.mixStale.rebuild")),
      ),
    );
  }

  function render(): void {
    if (!state) {
      workspace.hidden = true;
      stepBar.hidden = true;
      lead.hidden = true;
      noneCard.hidden = false;
      setChildren(
        noneHost,
        h("p", {}, t("pj.none")),
        missing ? h("button", { type: "button", class: "btn btn-primary", "data-testid": "pj-create", onclick: () => void run(() => api.create()) }, t("pj.create")) : null,
      );
      return;
    }
    const { project } = state;
    noneCard.hidden = true;
    workspace.hidden = false;
    stepBar.hidden = false;
    lead.hidden = false;
    const ready = readiness(project, state.outputs);
    // the editor needs the recordings only: the transcript fills in beside it when it is ready
    const editable = hasAudio(project);
    const leadKey: MessageKey = ready.ready
      ? "flow.lead.ready"
      : ready.missing.length > 0
      ? "flow.lead.outputsMissing"
      : editable
      ? project.transcript.status === "failed"
        ? "flow.lead.trFailed"
        : project.transcript.status === "running" || state.jobs.some((job) => (job.kind === "transcribe" || job.kind === "conform") && ACTIVE.has(job.status))
        ? "flow.lead.transcribing"
        : "flow.lead.trNotStarted"
      : "flow.lead.prepare";
    lead.textContent = t(leadKey);
    // until the user picks a step, the page shows the first one that is not done: the editor as soon as the recordings are ready
    if (!stepChosen) tabs.select(editable ? "episode" : "prepare");

    const available = hasAudio(project);
    needEpisode.hidden = available;
    epBody.hidden = !available;
    needShorts.hidden = available;
    shortsBody.hidden = !available;
    needCover.hidden = available;
    coverBody.hidden = !available;

    renderStale(state);
    renderPrepare(state);
    renderDetails(state);
    syncStage(project);
    stg?.setMedia(project);
    pullTrim(project);
    syncPanels(state);
    syncExport(state);
    syncPublishing(state);
    chip.update(state.jobs);
    stg?.update(state.jobs);
    updateMarks();
  }

  const el = page(
    h("header", { class: "ws-head" }, h("h1", { class: "page-title" }, t("flow.title")), h("span", { class: "hint", "data-testid": "pj-sid" }, t("room.session", { id: api.sid.slice(0, 8) }))),
    lead,
    stepBar,
    notice,
    staleHost,
    noneCard,
    workspace,
  );
  built = true;
  syncEditor();
  void refresh();
  return {
    el,
    dispose: () => {
      disposed = true;
      window.clearTimeout(trRetryTimer);
      window.clearTimeout(liveTimer);
      document.removeEventListener("visibilitychange", onTabShown);
      window.clearTimeout(timer);
      stream?.close();
      window.clearTimeout(lightTimer);
      window.clearTimeout(syncTimer);
      offOpen?.();
      chip.dispose();
      wide.removeEventListener("change", keepOpen);
      trPanel?.dispose();
      trLive?.dispose();
      disposeBoard(lay);
      audioTimeline?.dispose();
      exPanel?.dispose();
      clPanel?.dispose();
      pubPanel?.dispose();
      stg?.dispose();
    },
  };
}

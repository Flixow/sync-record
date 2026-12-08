import type { Chapter, ChapterIssue } from "../../shared/chapters.js";
import type { ModelPlace, ModelPlaceView, ResultUse } from "../../shared/model-results.js";
import type { ClipProject } from "../../shared/clips.js";
import type { Edl, Range } from "../../shared/edl.js";
import type { Lang } from "../../shared/lexicon.js";
import type { Aspect, Background, LayoutSource } from "../../shared/layout.js";
import type { JobRecord, ProjectFile, ProjectOutputs } from "../../shared/project.js";
import type { PublishDraft, ThumbnailKind } from "../../shared/publish.js";
import type { Span } from "../../shared/scene-plan.js";
import type { Scene, SceneOverride, ScenePlan } from "../../shared/scenes.js";
import type { ProposalList, ProposalsView } from "../../shared/shorts-proposals.js";
import type { ShortsRun } from "../../shared/shorts-run.js";
import type { Silence } from "../../shared/silence.js";
import type { PartialTranscript, TranscriptFile } from "../../shared/transcript.js";
import { ApiError } from "./api.js";
import { withToken, type MediaTokenKeeper } from "./media-token.js";

export interface ProjectState {
  project: ProjectFile;
  /** The preview sound was mixed from other tracks or levels than the project has now: preparing the recordings again rebuilds it. */
  mixStale: boolean;
  jobs: JobRecord[];
  disk: { freeBytes: number | null; minFreeBytes: number };
  /** What the server found on disk for the outputs of the preparation. Absent from an older server: the page then judges by the stage statuses alone. */
  outputs?: ProjectOutputs;
  settings: {
    /** The server names a renderer for the full edit of a short; absent or false: the offer is not shown. */
    studioRender?: boolean;
    /** How much slower (above 1) or faster (below 1) this server renders than the built-in estimate, from its finished renders; absent: 1. The page's "about 0:25" before the click is scaled by it. */
    renderCalibration?: number;
    loudnessLufs: number;
    truePeakDb: number;
    retention: string;
    llm: boolean;
    llmRemote: boolean;
    autoPrepare: boolean;
  };
}

/** The saved edit decision list of a project; `rev` counts its saves. */
export interface EdlFile extends Edl {
  schemaVersion: number;
  rev: number;
  updatedAtMs: number;
  /** Present when the first revision was the automatic cut of the wait before the second participant: [0, ms). */
  autoTrim?: { kind: "leadIn"; ms: number };
}

export interface SilenceReport {
  options: { minSilenceMs: number; keepMs: number; edgeMs: number };
  silences: Silence[];
}

export interface SilenceQuery {
  minSilenceMs: number;
  keepMs: number;
}

/** What the edit state needs of the server: the EDL file and a revision-checked save. */
export interface EdlBackend {
  edl(): Promise<EdlFile>;
  /** `keepalive` lets the request finish while the page is being left. */
  saveEdl(baseRev: number, removed: Range[], keepalive?: boolean): Promise<EdlFile>;
}

/** What a layout save carries: the plan, the shape of the picture and what is behind the tiles. */
export interface ScenesBody {
  plan: ScenePlan;
  aspect: Aspect;
  background: Background;
}

/** The saved layout of a project, with the scenes it resolves to on the project timeline and the picture sources it can show. */
export interface ScenesFile extends ScenesBody {
  schemaVersion: number;
  rev: number;
  updatedAtMs: number;
  scenes: Scene[];
  sources: LayoutSource[];
}

/** What the layout state needs of the server: the scenes file and a revision-checked save. */
export interface ScenesBackend {
  scenes(): Promise<ScenesFile>;
  saveScenes(baseRev: number, body: ScenesBody, keepalive?: boolean): Promise<ScenesFile>;
}

/** One finished export of a project. */
export interface ExportRecord {
  id: string;
  preset: string;
  /** Path relative to the project directory. */
  file: string;
  bytes: number;
  durationMs: number;
  createdAtMs: number;
  /** Integrated loudness the file was normalised to; null when it was not normalised. */
  loudnessLufs: number | null;
  /** The revision of the cut list the export was rendered from. */
  edlRev: number;
  /** The id of the approved short this export was made from; absent for an export of the whole episode. */
  clip?: string;
  /** Whether the file is on the server's disk now. An export record can outlive its file; a short whose render has no file is not "done". */
  exists: boolean;
}

/** The saved clips of a project; `rev` counts the saves (a save made on another revision is refused). */
export interface ClipsFile {
  schemaVersion: number;
  rev: number;
  updatedAtMs: number;
  clips: ClipProject[];
}

export interface ChapterValidation {
  ok: boolean;
  errors: string[];
  issues: ChapterIssue[];
}

/** Chapters of the edited program, whether YouTube accepts them, and the description text. */
export interface ChaptersReport {
  chapters: Chapter[];
  validation: ChapterValidation;
  text: string;
  /** The titles come from the language model (otherwise from the keyword rules). */
  llmUsed: boolean;
  llmAvailable: boolean;
  /** This request asked the model (a click on its control); a read never does. */
  llmAsked: boolean;
  llmFailure: string | null;
  /** The estimate of the next click and what the kept model answer says about the episode now. */
  model: ModelPlaceView;
}

export interface PublishDraftReport {
  /** Null: a read of a project whose draft was never made. */
  draft: PublishDraft | null;
  llmUsed: boolean;
  /** The kept model draft is what is shown (a read, or a request that failed and left it). */
  keptShown: boolean;
  llmAvailable: boolean;
  llmAsked: boolean;
  llmFailure: string | null;
  /** The chapters the description was assembled with, or rebuilt for. */
  chapters: Chapter[];
  validation: ChapterValidation;
  model: ModelPlaceView;
  /** The chapter block of the description against the cut as it is now: already current, rebuilt for it, or not safe to rebuild (Copy is blocked). */
  chapterBlock: { status: "current" | "updated" | "blocked"; reason: "changed" | "too-long" | null };
  /** The language the draft is written in. */
  language: Lang;
}

/** A suggested scene plan: overrides for the editor's own plan, and lists of stretches that are advisory only. */
export interface ScenePlanSuggestion {
  source: "llm" | "rules";
  /** Made by this request (a successful click): its overrides are applied once. A kept answer shown again is not fresh. */
  fresh: boolean;
  llmAvailable: boolean;
  llmFailure: string | null;
  segments: number;
  overrides: SceneOverride[];
  /** Free text when `source` is "llm", otherwise a code (a clip reason key or "silence"). */
  highlights: Span[];
  cuts: Span[];
  model: ModelPlaceView;
}

/** What a read of the scene plan place shows: the kept answer's lists (null: nothing kept) and the estimate. */
export interface ScenePlanRead {
  result: ScenePlanSuggestion | null;
  model: ModelPlaceView;
}

/** Headline options for a thumbnail frame, from the words spoken there. */
export interface ThumbnailHooksReport {
  /** Up to three options of at most five words. */
  hooks: string[];
  /** What is said at the frame. */
  sentence: string;
  /** The title the options were made not to repeat. */
  title: string;
  llmUsed: boolean;
  /** The kept ideas of this frame are what is shown. */
  keptShown: boolean;
  llmAvailable: boolean;
  llmAsked: boolean;
  llmFailure: string | null;
  model: ModelPlaceView;
}

async function call<T>(token: string, method: string, path: string, json?: unknown, keepalive = false): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(json);
  }
  const response = await fetch(path, { method, headers, body, keepalive, signal: AbortSignal.timeout(60_000) });
  const text = await response.text();
  const parsed = ((): Record<string, unknown> => {
    try {
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  })();
  if (!response.ok) throw new ApiError(response.status, String(parsed.error ?? "request_failed"), parsed);
  return parsed as T;
}

/** Host-only API of the post-production project of one session. */
export class ProjectApi implements EdlBackend, ScenesBackend {
  constructor(
    readonly sid: string,
    readonly token: string,
    /** The short-lived media token, kept fresh: the only token that goes into media and transcript URLs. */
    private readonly mediaTokens: MediaTokenKeeper,
  ) {}

  /** The media token as it is now; URLs are built with it when asked for, and a renewal changes it for the URLs built afterwards. */
  get mediaToken(): string {
    return this.mediaTokens.token;
  }

  /** Asks for a new media token (concurrent calls share one request); resolves to whether one was obtained. */
  refreshMediaToken = (): Promise<boolean> => this.mediaTokens.refresh();

  /**
   * The URL of a media file that failed, ready to be loaded again: with the current token and a parameter that keeps the browser from
   * reusing the failed response. When the server refuses the current token (or it is near its end), a new one is fetched first.
   * A server that does not answer is no reason to wait: the reload then shows that itself.
   */
  async retryMediaUrl(url: string): Promise<string> {
    if (this.mediaTokens.due()) {
      await this.mediaTokens.refresh();
    } else {
      try {
        const probe = await fetch(withToken(url, this.mediaToken), { method: "HEAD", signal: AbortSignal.timeout(15_000) });
        if (probe.status === 401 || probe.status === 403) await this.mediaTokens.refresh();
      } catch {
        // unreachable or too slow: the reload will say so
      }
    }
    return withToken(url, this.mediaToken, Date.now());
  }

  private path(suffix = ""): string {
    return `/api/sessions/${this.sid}/project${suffix}`;
  }

  state = () => call<ProjectState>(this.token, "GET", this.path());
  create = () => call<ProjectFile>(this.token, "POST", this.path());
  startJob = (kind: string, params: Record<string, unknown> = {}) => call<JobRecord>(this.token, "POST", this.path("/jobs"), { kind, params });
  cancelJob = (id: string) => call<JobRecord>(this.token, "POST", this.path(`/jobs/${id}/cancel`));
  transcript = () => call<TranscriptFile>(this.token, "GET", this.path("/transcript"));
  /** What a running transcript job has so far, from word `since` on (the list only grows within one run); rejects with a 404 `ApiError` when none runs. */
  transcriptPartial = (since = 0) => call<PartialTranscript>(this.token, "GET", this.path(`/transcript/partial?since=${Math.max(0, Math.floor(since))}`));
  edl = () => call<EdlFile>(this.token, "GET", this.path("/edl"));
  saveEdl = (baseRev: number, removed: Range[], keepalive = false) => call<EdlFile>(this.token, "PUT", this.path("/edl"), { baseRev, removed }, keepalive);
  silences = (query: SilenceQuery) => call<SilenceReport>(this.token, "GET", this.path(`/silences?minSilenceMs=${Math.round(query.minSilenceMs)}&keepMs=${Math.round(query.keepMs)}`));
  scenes = () => call<ScenesFile>(this.token, "GET", this.path("/scenes"));
  saveScenes = (baseRev: number, body: ScenesBody, keepalive = false) => call<ScenesFile>(this.token, "PUT", this.path("/scenes"), { baseRev, ...body }, keepalive);
  exports = async () => (await call<{ exports: ExportRecord[] }>(this.token, "GET", this.path("/exports"))).exports;
  deleteExport = async (id: string) => (await call<{ exports: ExportRecord[] }>(this.token, "DELETE", this.path(`/exports/${encodeURIComponent(id)}`))).exports;
  suggestScenePlan = (llm: boolean) => call<ScenePlanSuggestion>(this.token, "POST", this.path("/scenes/suggest"), { llm });
  /** The kept scene plan answer and the estimate of the next click; reading never reaches the language model. */
  readScenePlan = () => call<ScenePlanRead>(this.token, "GET", this.path("/scenes/suggest"));
  dropCache = (scope: "proxies" | "all") => call<ProjectFile>(this.token, "DELETE", this.path("/cache"), { scope });
  clips = () => call<ClipsFile>(this.token, "GET", this.path("/clips"));
  saveClips = (baseRev: number, clips: ClipProject[]) => call<ClipsFile>(this.token, "PUT", this.path("/clips"), { baseRev, clips });
  /** Starts a run on the server, or returns the one that is active: `llm` false is "propose again" by the rules, true is one request to the model (the priced control). */
  suggestClips = (llm: boolean) => call<{ run: ShortsRun }>(this.token, "POST", this.path("/clips/suggest"), { llm });
  /** The proposals the server keeps (recomputed first when the transcript or the episode edit changed), and what asking the model would cost. */
  proposals = () => call<ProposalsView>(this.token, "GET", this.path("/clips/proposals"));
  /** Discards one proposal for good; answers with the list as it is now. `keepalive` lets the request finish while the page is being left (the board's discard waits for its "Undo"). */
  discardProposal = (list: ProposalList, id: string, keepalive = false) => call<ProposalsView>(this.token, "POST", this.path("/clips/proposals/discard"), { list, id }, keepalive);
  /** The newest run of "Suggest shorts" of the project, finished or not (null: none yet). */
  shortsRun = () => call<{ run: ShortsRun | null }>(this.token, "GET", this.path("/clips/suggest"));
  /** The chapters by the rules; reading never reaches the language model. */
  chapters = () => call<ChaptersReport>(this.token, "GET", this.path("/chapters"));
  /** One request to the language model for the titles of the chapters (the click on its control). */
  titleChapters = () => call<ChaptersReport>(this.token, "POST", this.path("/chapters"), { llm: true });
  publishDraft = (llm: boolean) => call<PublishDraftReport>(this.token, "POST", this.path("/publish/draft"), { llm });
  /** The kept draft (when the person selected it) and the estimate; reading never reaches the language model. */
  readDraft = (query: { name?: string } = {}) => call<PublishDraftReport>(this.token, "GET", this.path(`/publish/draft${query.name ? `?name=${encodeURIComponent(query.name)}` : ""}`));
  /** The person's choice between the language model's kept result and the rules' result of a place; no request to the model. */
  useResult = (place: ModelPlace, use: ResultUse, atMs?: number) => call<{ place: string; use: ResultUse }>(this.token, "POST", this.path(`/model-results/${place}/use`), { use, ...(atMs === undefined ? {} : { atMs }) });
  /** Throws the kept result of a place away (the person's own action). */
  discardResult = (place: ModelPlace, atMs?: number) => call<{ place: string; discarded: boolean }>(this.token, "POST", this.path(`/model-results/${place}/discard`), atMs === undefined ? {} : { atMs });
  /** Queues the pictures of the best moments, or (with `around`) of the moments just before and after one; read the job's `ThumbnailPreviewsResult`. */
  thumbnailPreviews = (kind: ThumbnailKind, around?: number) => call<JobRecord>(this.token, "POST", this.path("/thumbnail/previews"), { kind, ...(around === undefined ? {} : { around }) });
  thumbnailHooks = (atMs: number, llm: boolean, title?: string) => call<ThumbnailHooksReport>(this.token, "POST", this.path("/thumbnail/hooks"), { atMs, llm, ...(title ? { title } : {}) });
  /** The ideas for a frame without a request to the model: the kept ones when selected, else the rules'; and the estimate of a click. */
  readHooks = (atMs: number, title?: string) => call<ThumbnailHooksReport>(this.token, "GET", this.path(`/thumbnail/hooks?atMs=${Math.round(atMs)}${title ? `&title=${encodeURIComponent(title)}` : ""}`));
  /** Downloads the denoiser model onto the server: the one request of post-production that reaches the internet. */
  downloadDenoiseModel = () => call<{ ok: boolean }>(this.token, "POST", this.path("/audio/denoise-model"));

  /** Download URL of the transcript in a text format. */
  transcriptUrl(format: "srt" | "vtt" | "txt", speakers: boolean): string {
    return `${this.path(`/transcript/${format}`)}?token=${encodeURIComponent(this.mediaToken)}&speakers=${speakers ? 1 : 0}`;
  }

  /** URL of a project file for media elements; they cannot send headers, so the short-lived media token goes in the query. */
  mediaUrl(relative: string): string {
    return `${this.path("/media/")}${relative.split("/").map(encodeURIComponent).join("/")}?token=${encodeURIComponent(this.mediaToken)}`;
  }

  /**
   * URL of the server's stream of the project's jobs (server-sent events): every message is `{ "jobs": JobRecord[] }`, the same list `state()` carries.
   * An `EventSource` cannot send headers, so the media token goes in the query, as for the media URLs.
   */
  eventsUrl(): string {
    return `${this.path("/events")}?token=${encodeURIComponent(this.mediaToken)}`;
  }

  /** A waveform peaks file (one unsigned byte per 10 ms, aligned to the project timeline). */
  async peaks(relative: string): Promise<Uint8Array> {
    const response = await fetch(this.mediaUrl(relative), { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new ApiError(response.status, "request_failed", {});
    return new Uint8Array(await response.arrayBuffer());
  }
}

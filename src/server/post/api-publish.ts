import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { chaptersForYoutube, formatChapters, topKeywords, validateChapters, wordsThroughEdl, type Chapter } from "../../shared/chapters.js";
import { captionStyleById } from "../../shared/captions.js";
import { adjustRange, type ClipProject } from "../../shared/clips.js";
import { DEFAULT_SHORT_STYLE, HOOK_TEXT_MAX, parseShortStyle, type ShortStyle } from "../../shared/effects.js";
import { presetById } from "../../shared/presets.js";
import type { ProjectFile } from "../../shared/project.js";
import { parseSegments, segmentsBounds } from "../../shared/segments.js";
import { SHORTS_DEFAULT_COUNT } from "../../shared/shorts.js";
import { draftTitleAndDescription, type ThumbnailKind } from "../../shared/publish.js";
import { fallbackHooks, mergeHooks } from "../../shared/thumb-hooks.js";
import { sentenceContext } from "../../shared/thumb-moments.js";
import type { TranscriptFile } from "../../shared/transcript.js";
import { HttpError } from "../errors.js";
import * as v from "../validate.js";
import { readEdl } from "./edl-store.js";
import { microphoneLevels } from "./mic-levels.js";
import type { Http } from "./api.js";
import type { PostProduction } from "./index.js";
import { createLlmClient, llmChapterTitles, llmDraft, llmThumbnailHooks } from "./llm.js";
import { writeJson } from "./projects.js";
import { TRANSCRIPT_FILE } from "./transcribe.js";

const CLIPS_FILE = "clips.json";
const MAX_CLIPS = 500;

export interface ClipsFile {
  schemaVersion: 1;
  rev: number;
  updatedAtMs: number;
  clips: ClipProject[];
}

export async function readClips(dir: string): Promise<ClipsFile> {
  try {
    return JSON.parse(await readFile(path.join(dir, CLIPS_FILE), "utf8")) as ClipsFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, rev: 0, updatedAtMs: 0, clips: [] };
    throw error;
  }
}

const writes = new Map<string, Promise<unknown>>();

function saveClips(dir: string, baseRev: number, clips: ClipProject[]): Promise<ClipsFile> {
  const work = (writes.get(dir) ?? Promise.resolve()).then(async () => {
    const current = await readClips(dir);
    if (current.rev !== baseRev) throw new HttpError(409, "clips_conflict", { rev: current.rev });
    const file: ClipsFile = { schemaVersion: 1, rev: current.rev + 1, updatedAtMs: Date.now(), clips };
    await writeJson(path.join(dir, CLIPS_FILE), file);
    return file;
  });
  writes.set(dir, work.catch(() => undefined));
  return work;
}

export async function transcriptOf(post: PostProduction, sid: string): Promise<TranscriptFile> {
  try {
    return JSON.parse(await readFile(path.join(post.store.dir(sid), TRANSCRIPT_FILE), "utf8")) as TranscriptFile;
  } catch {
    throw new HttpError(409, "transcript_missing");
  }
}

/** Level tracks of every participant's microphone, by participant id. */
export async function speakerLevels(project: ProjectFile, dir: string): Promise<{ pid: string; levels: Int8Array }[]> {
  const { levels } = await microphoneLevels(project, dir).catch(() => ({ levels: new Map<string, Int8Array>() }));
  const out: { pid: string; levels: Int8Array }[] = [];
  for (const participant of project.participants) {
    const own = project.sources.filter((source) => source.participantId === participant.id && source.audio);
    const mic = own.find((source) => source.kind === "audio") ?? own[0];
    const micLevels = mic ? levels.get(mic.id) : undefined;
    if (micLevels) out.push({ pid: participant.id, levels: micLevels });
  }
  return out;
}

export const languageOf = (transcript: TranscriptFile): "en" | "pl" => (transcript.lang === "pl" ? "pl" : "en");

function hookField(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "invalid_field", { field: "hook" });
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length > HOOK_TEXT_MAX) throw new HttpError(400, "invalid_field", { field: "hook" });
  return text;
}

/** The effect choices of a saved short; the defaults are not stored, so a short that never left them has no `style`. */
function styleField(value: unknown): ShortStyle | null {
  if (value === undefined || value === null) return null;
  let style: ShortStyle;
  try {
    style = parseShortStyle(value);
  } catch {
    throw new HttpError(400, "invalid_field", { field: "style" });
  }
  if (style.captions !== null && style.captions !== "off" && !captionStyleById(style.captions)) throw new HttpError(400, "invalid_field", { field: "style" });
  return JSON.stringify(style) === JSON.stringify(DEFAULT_SHORT_STYLE) ? null : style;
}

function parseClips(value: unknown, sid: string, durationMs: number): ClipProject[] {
  if (!Array.isArray(value) || value.length > MAX_CLIPS) throw new HttpError(400, "invalid_field", { field: "clips" });
  const seen = new Set<string>();
  return value.map((item) => {
    const o = v.asObject(item);
    const id = v.id(o.id, "clips");
    if (seen.has(id)) throw new HttpError(400, "invalid_field", { field: "clips" });
    seen.add(id);
    const preset = v.str(o.preset, "clips", 64);
    if (!presetById(preset)) throw new HttpError(400, "invalid_field", { field: "clips" });
    // the hook text is the person's to change or empty (an empty text is no hook card), and it fits the hook card of a 9:16 short
    const hook = o.hook === undefined ? undefined : hookField(o.hook);
    const style = styleField(o.style);
    // a compilation names its excerpts in playing order; the clip's own start and end are then where it lies in the recording
    if (o.segments !== undefined) {
      let segments;
      try {
        segments = parseSegments(o.segments, durationMs);
      } catch {
        throw new HttpError(400, "invalid_field", { field: "clips" });
      }
      if (segments.length < 2) throw new HttpError(400, "invalid_field", { field: "clips" });
      const bounds = segmentsBounds(segments);
      return { id, parentSid: sid, s: bounds.s, e: bounds.e, preset, name: v.str(o.name, "clips", 120), ...(hook !== undefined ? { hook } : {}), ...(style ? { style } : {}), segments };
    }
    const s = Math.round(v.num(o.s, "clips"));
    const e = Math.round(v.num(o.e, "clips"));
    if (s < 0 || e <= s || e > durationMs) throw new HttpError(400, "invalid_field", { field: "clips" });
    return { id, parentSid: sid, s, e, preset, name: v.str(o.name, "clips", 120), ...(hook !== undefined ? { hook } : {}), ...(style ? { style } : {}) };
  });
}

const CHAPTER_MEMO_MAX = 50;
/** Model-titled chapter lists by (project, language, template list): the chapters box reloads often and must not call the model every time. */
const chapterMemo = new Map<string, Chapter[]>();

/** Clips, chapters, titles and thumbnail candidates; every one of them works without the optional language model. */
export async function handlePublishRoutes(post: PostProduction, sid: string, rest: string[], method: string, req: IncomingMessage, res: ServerResponse, http: Http): Promise<boolean> {
  const dir = post.store.dir(sid);
  if (rest[0] === "clips" && rest.length === 1) {
    const project = await post.store.require(sid);
    if (method === "GET") {
      http.json(res, 200, await readClips(dir));
      return true;
    }
    if (method === "PUT") {
      const body = await http.readJson(req);
      http.json(res, 200, await saveClips(dir, v.nonNegativeInt(body.baseRev, "baseRev"), parseClips(body.clips, sid, project.durationMs)));
      return true;
    }
  }
  if (rest[0] === "clips" && rest[1] === "suggest" && rest.length === 2) {
    if (method === "GET") {
      await post.store.require(sid);
      http.json(res, 200, { run: await post.shorts.latest(sid) });
      return true;
    }
    if (method === "POST") {
      await post.store.require(sid);
      const body = await http.readJson(req);
      const count = body.count === undefined ? SHORTS_DEFAULT_COUNT : v.nonNegativeInt(body.count, "count");
      // the model is asked only when the request says so (`llm: true`, from the priced control); anything else is "propose again" by the rules
      // the run goes on without this request: the answer is the run as it starts (or the one that is already active), and the page follows it with GET
      http.json(res, 202, { run: await post.shorts.start(sid, { llm: body.llm === true, count }) });
      return true;
    }
  }
  if (rest[0] === "clips" && rest[1] === "proposals" && rest.length === 2 && method === "GET") {
    await post.store.require(sid);
    http.json(res, 200, await post.proposals.view(sid));
    return true;
  }
  if (rest[0] === "clips" && rest[1] === "proposals" && rest[2] === "discard" && rest.length === 3 && method === "POST") {
    await post.store.require(sid);
    const body = await http.readJson(req);
    const list = body.list === undefined ? "rule" : body.list;
    if (list !== "rule" && list !== "model") throw new HttpError(400, "invalid_field", { field: "list" });
    if (!(await post.proposals.discard(sid, list, v.str(body.id, "id", 200)))) throw new HttpError(404, "proposal_not_found");
    http.json(res, 200, await post.proposals.view(sid));
    return true;
  }
  if (rest[0] === "clips" && rest[1] === "adjust" && rest.length === 2 && method === "POST") {
    await post.store.require(sid);
    const body = await http.readJson(req);
    const transcript = await transcriptOf(post, sid);
    const change = { ...(body.sMs === undefined ? {} : { sMs: v.num(body.sMs, "sMs") }), ...(body.eMs === undefined ? {} : { eMs: v.num(body.eMs, "eMs") }) };
    http.json(res, 200, adjustRange({ s: v.num(body.s, "s"), e: v.num(body.e, "e") }, transcript.words, change));
    return true;
  }
  if (rest[0] === "chapters" && rest.length === 1 && method === "GET") {
    const project = await post.store.require(sid);
    const transcript = await transcriptOf(post, sid);
    const edl = await readEdl(dir);
    const duration = project.durationMs - edl.removed.reduce((sum, range) => sum + range.e - range.s, 0);
    const baseChapters = chaptersForYoutube(transcript.words, project.durationMs, edl);
    // the listed chapters are the ones the description gets: the model (when the host configured one) titles them here too, once per
    // distinct list; the keyword titles of the rules are the fallback
    const llm = createLlmClient(new URL(req.url ?? "/", "http://x").searchParams.get("llm") === "0" ? null : post.config.post.llm);
    const language = languageOf(transcript);
    const memoKey = `${sid}|${language}|${baseChapters.map((chapter) => `${chapter.startMs}:${chapter.title}`).join("|")}`;
    let titled = chapterMemo.get(memoKey) ?? null;
    if (!titled && llm.enabled) {
      titled = await llmChapterTitles(llm, baseChapters, wordsThroughEdl(transcript.words, edl), language);
      if (titled) {
        if (chapterMemo.size >= CHAPTER_MEMO_MAX) chapterMemo.delete(chapterMemo.keys().next().value as string);
        chapterMemo.set(memoKey, titled);
      }
    }
    const chapters = titled ?? baseChapters;
    http.json(res, 200, { chapters, validation: validateChapters(chapters, duration), text: formatChapters(chapters), llmUsed: titled !== null, llmAvailable: post.config.post.llm !== null });
    return true;
  }
  if (rest[0] === "publish" && rest[1] === "draft" && rest.length === 2 && method === "POST") {
    const project = await post.store.require(sid);
    const body = await http.readJson(req);
    const transcript = await transcriptOf(post, sid);
    const edl = await readEdl(dir);
    const baseChapters = chaptersForYoutube(transcript.words, project.durationMs, edl);
    const language = body.language === "pl" || body.language === "en" ? body.language : languageOf(transcript);
    const names = new Map(project.participants.map((p) => [p.id, p.name]));
    const llm = createLlmClient(body.llm !== false ? post.config.post.llm : null);
    // the model only retitles the chapters (times and count stay), then writes the titles and summary around them
    const retitled = llm.enabled ? await llmChapterTitles(llm, baseChapters, wordsThroughEdl(transcript.words, edl), language) : null;
    const chapters = retitled ?? baseChapters;
    const input = { words: transcript.words, chapters, speakers: transcript.speakers.map((s) => names.get(s.pid) ?? s.name), language, ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim().slice(0, 120) } : {}) } as const;
    const improved = llm.enabled ? await llmDraft(llm, input) : null;
    const llmUsed = improved !== null || retitled !== null;
    http.json(res, 200, { draft: improved ?? draftTitleAndDescription(input), llmUsed, llmAvailable: post.config.post.llm !== null, llmFailure: llmUsed ? null : (llm.lastFailure ?? null), chapters, validation: validateChapters(chapters, project.durationMs - edl.removed.reduce((sum, range) => sum + range.e - range.s, 0)) });
    return true;
  }
  if (rest[0] === "thumbnail" && rest[1] === "previews" && rest.length === 2 && method === "POST") {
    const project = await post.store.require(sid);
    const body = await http.readJson(req);
    const params: Record<string, unknown> = { kind: (body.kind === "short" ? "short" : "video") satisfies ThumbnailKind };
    if (body.around !== undefined) {
      const around = v.num(body.around, "around");
      if (around < 0 || around > project.durationMs) throw new HttpError(400, "invalid_field", { field: "around" });
      params.around = Math.round(around);
    }
    // the job kind is queued here and not through POST /jobs: previews are made by this panel only
    http.json(res, 202, await post.jobs.enqueue(sid, "thumbnail-previews", params));
    return true;
  }
  if (rest[0] === "thumbnail" && rest[1] === "hooks" && rest.length === 2 && method === "POST") {
    const project = await post.store.require(sid);
    const body = await http.readJson(req);
    const atMs = v.num(body.atMs, "atMs");
    if (atMs < 0 || atMs > project.durationMs) throw new HttpError(400, "invalid_field", { field: "atMs" });
    const transcript = await transcriptOf(post, sid);
    const language = body.language === "pl" || body.language === "en" ? body.language : languageOf(transcript);
    const title = typeof body.title === "string" && body.title.trim() !== "" ? body.title.trim().slice(0, 120) : (draftTitleAndDescription({ words: transcript.words, chapters: [], speakers: [], language }).titles[0] ?? "");
    const { sentence, context } = sentenceContext(transcript.words, atMs);
    // text only: the model reads the words spoken at the frame and the title, never a picture
    const llm = createLlmClient(body.llm !== false ? post.config.post.llm : null);
    const written = llm.enabled ? await llmThumbnailHooks(llm, { sentenceAroundFrame: context, title, language }) : null;
    const rules = fallbackHooks({ sentence, title, keywords: topKeywords(transcript.words, 12, language).map((keyword) => keyword.text), language });
    http.json(res, 200, { hooks: mergeHooks([written ?? [], rules], title), sentence, title, llmUsed: written !== null, llmAvailable: post.config.post.llm !== null, llmFailure: llm.enabled && written === null ? (llm.lastFailure ?? null) : null });
    return true;
  }
  return false;
}

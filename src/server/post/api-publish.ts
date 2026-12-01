import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { chaptersForYoutube, formatChapters, topKeywords, validateChapters, wordsThroughEdl } from "../../shared/chapters.js";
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
import { chaptersPlace, draftPlace, hooksPlace } from "./model-places.js";
import { currentKey, discard, isPlace, keep, readResults, setUse, textBasis } from "./model-results.js";
import { chapterLines, keptDraftBlock, type ResultKey } from "../../shared/model-results.js";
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
  if (rest[0] === "chapters" && rest.length === 1 && (method === "GET" || method === "POST")) {
    const project = await post.store.require(sid);
    const transcript = await transcriptOf(post, sid);
    const edl = await readEdl(dir);
    const duration = project.durationMs - edl.removed.reduce((sum, range) => sum + range.e - range.s, 0);
    const baseChapters = chaptersForYoutube(transcript.words, project.durationMs, edl);
    const words = wordsThroughEdl(transcript.words, edl);
    const key = (await currentKey(dir)) as ResultKey;
    // a read never reaches the model; POST with `llm: true` is the click on the control that names it, one request that titles this list
    const asked = method === "POST" && (await http.readJson(req)).llm === true;
    const llm = createLlmClient(asked ? post.config.post.llm : null);
    const titled = llm.enabled ? await llmChapterTitles(llm, baseChapters, words, languageOf(transcript)) : null;
    // only a successful answer replaces the kept one; a failed request leaves it where it is
    if (titled !== null) await keep(dir, "chapters", key, titled);
    const place = chaptersPlace(post.config.post.llm, await readResults(dir), key, baseChapters, words, languageOf(transcript));
    const chapters = place.chapters;
    http.json(res, 200, { chapters, validation: validateChapters(chapters, duration), text: formatChapters(chapters), llmUsed: titled !== null, llmAvailable: post.config.post.llm !== null, llmAsked: llm.enabled, llmFailure: llm.enabled && titled === null ? (llm.lastFailure ?? null) : null, model: place.model });
    return true;
  }
  if (rest[0] === "publish" && rest[1] === "draft" && rest.length === 2 && (method === "POST" || method === "GET")) {
    const project = await post.store.require(sid);
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = method === "POST" ? await http.readJson(req) : { language: url.searchParams.get("language") ?? undefined, name: url.searchParams.get("name") ?? undefined };
    const transcript = await transcriptOf(post, sid);
    const edl = await readEdl(dir);
    const language = body.language === "pl" || body.language === "en" ? body.language : languageOf(transcript);
    const names = new Map(project.participants.map((p) => [p.id, p.name]));
    const key = (await currentKey(dir)) as ResultKey;
    // the chapter list the draft is written with is the one the page shows: the model's titles where it has them (the chain), else the rules'
    const baseChapters = chaptersForYoutube(transcript.words, project.durationMs, edl);
    const llmSettings = post.config.post.llm;
    const chapters = chaptersPlace(llmSettings, await readResults(dir), key, baseChapters, [], languageOf(transcript)).chapters;
    const input = { words: transcript.words, chapters, speakers: transcript.speakers.map((s) => names.get(s.pid) ?? s.name), language, ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim().slice(0, 120) } : {}) } as const;
    // one request, for the titles and the summary; the chapter titles are a request of their own (POST /chapters)
    const llm = createLlmClient(method === "POST" && body.llm === true ? llmSettings : null);
    const improved = llm.enabled ? await llmDraft(llm, input) : null;
    if (improved !== null) await keep(dir, "draft", key, { draft: improved, chapters: chapterLines(chapters) });
    const results = await readResults(dir);
    const kept = results.draft;
    // in effect: the draft this request made; else, for a read or a failed request, the kept one when it is selected; a plain request without the model is the rules' draft
    const keptShown = improved === null && kept !== null && kept.use === "model" && (method === "GET" || llm.enabled);
    const fresh = improved !== null ? improved : keptShown && kept !== null ? kept.value.draft : method === "GET" && kept === null ? null : draftTitleAndDescription(input);
    // the kept draft is the person's paid result and stays as the model wrote it, except the chapter block of its description: that follows the cut as it is now (computed on every read, the file is not touched)
    const block = keptShown && kept !== null ? keptDraftBlock(kept.value, chapters, language) : null;
    const shown = fresh !== null && block !== null ? { ...fresh, description: block.description } : fresh;
    http.json(res, 200, { draft: shown, chapterBlock: block === null ? { status: "current", reason: null } : { status: block.status, reason: block.reason }, language, llmUsed: improved !== null, keptShown: keptShown && fresh !== null, llmAvailable: llmSettings !== null, llmAsked: llm.enabled, llmFailure: improved !== null ? null : (llm.lastFailure ?? null), chapters, validation: validateChapters(chapters, project.durationMs - edl.removed.reduce((sum, range) => sum + range.e - range.s, 0)), model: draftPlace(llmSettings, results, key, input) });
    return true;
  }
  if (rest[0] === "model-results" && rest.length === 3 && rest[2] === "use" && method === "POST") {
    await post.store.require(sid);
    const place = rest[1];
    if (!isPlace(place)) throw new HttpError(404, "not_found");
    const body = await http.readJson(req);
    if (body.use !== "model" && body.use !== "rules") throw new HttpError(400, "invalid_field", { field: "use" });
    await setUse(dir, place, body.use, place === "hooks" ? v.nonNegativeInt(body.atMs, "atMs") : undefined);
    http.json(res, 200, { place, use: body.use });
    return true;
  }
  if (rest[0] === "model-results" && rest.length === 3 && rest[2] === "discard" && method === "POST") {
    await post.store.require(sid);
    const place = rest[1];
    if (!isPlace(place)) throw new HttpError(404, "not_found");
    const body = await http.readJson(req);
    await discard(dir, place, place === "hooks" ? v.nonNegativeInt(body.atMs, "atMs") : undefined);
    http.json(res, 200, { place, discarded: true });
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
  if (rest[0] === "thumbnail" && rest[1] === "hooks" && rest.length === 2 && (method === "POST" || method === "GET")) {
    const project = await post.store.require(sid);
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = method === "POST" ? await http.readJson(req) : { atMs: Number(url.searchParams.get("atMs")), language: url.searchParams.get("language") ?? undefined, title: url.searchParams.get("title") ?? undefined };
    const atMs = v.num(body.atMs, "atMs");
    if (atMs < 0 || atMs > project.durationMs) throw new HttpError(400, "invalid_field", { field: "atMs" });
    const transcript = await transcriptOf(post, sid);
    const language = body.language === "pl" || body.language === "en" ? body.language : languageOf(transcript);
    const title = typeof body.title === "string" && body.title.trim() !== "" ? body.title.trim().slice(0, 120) : (draftTitleAndDescription({ words: transcript.words, chapters: [], speakers: [], language }).titles[0] ?? "");
    const { sentence, context } = sentenceContext(transcript.words, atMs);
    const key = (await currentKey(dir)) as ResultKey;
    const prompt = { sentenceAroundFrame: context, title, language } as const;
    // text only: the model reads the words spoken at the frame and the title, never a picture
    const llm = createLlmClient(method === "POST" && body.llm === true ? post.config.post.llm : null);
    const written = llm.enabled ? await llmThumbnailHooks(llm, prompt) : null;
    if (written !== null) await keep(dir, "hooks", key, { atMs: Math.round(atMs), hooks: written, basis: textBasis(context) }, Math.round(atMs));
    const rules = fallbackHooks({ sentence, title, keywords: topKeywords(transcript.words, 12, language).map((keyword) => keyword.text), language });
    const place = hooksPlace(post.config.post.llm, await readResults(dir), key, Math.round(atMs), prompt, textBasis(context));
    // the ideas of this frame the model made before are shown while they are selected, after a read, a plain request or a failed one
    const shownKept = written === null && place.kept !== null && place.kept.use === "model" && (method === "GET" || llm.enabled);
    const hooks = written !== null ? mergeHooks([written, rules], title) : shownKept ? (place.kept?.value.hooks ?? []) : mergeHooks([rules], title);
    http.json(res, 200, { hooks, sentence, title, llmUsed: written !== null, keptShown: shownKept, llmAvailable: post.config.post.llm !== null, llmAsked: llm.enabled, llmFailure: llm.enabled && written === null ? (llm.lastFailure ?? null) : null, model: place.model });
    return true;
  }
  return false;
}

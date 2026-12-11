import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { createGzip } from "node:zlib";
import { acceptsEncoding, GZIP_MIN_BYTES } from "../compress.js";
import { buildCues, toSrt, toTxt, toVtt, validateSrt, validateVtt, type TranscriptFile } from "../../shared/transcript.js";
import type { PostProduction } from "./index.js";
import { mixIsStale } from "./conform.js";
import { freeBytes } from "./jobs.js";
import { TRANSCRIPT_FILE, livePartial } from "./transcribe.js";
import { projectOutputs } from "./outputs.js";
import { layoutSources, resolveScenes } from "./layout-plan.js";
import { microphoneLevels } from "./mic-levels.js";
import { parseScenes, readScenes, saveScenes } from "./scenes-store.js";
import { suggestScenePlan } from "./scene-suggest.js";
import { llmTransport } from "./llm.js";
import { CAPTION_POSITIONS, parseColor, parseEffects } from "../../shared/effects.js";
import { estimateJobMs } from "./job-estimate.js";
import { captionStyleById } from "../../shared/captions.js";
import { ensureRnnoiseModel } from "./audio-clean.js";
import { handlePublishRoutes, readClips } from "./api-publish.js";
import { listExportsWithFiles, removeExport } from "./exports.js";
import { presetById } from "../../shared/presets.js";
import { parseSegments } from "../../shared/segments.js";
import { parseRanges, readEdl, saveEdl } from "./edl-store.js";
import { detectSilences, DEFAULT_SILENCE } from "../../shared/silence.js";
import { HttpError } from "../errors.js";
import * as v from "../validate.js";

const MEDIA_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".bin": "application/octet-stream",
  ".json": "application/json; charset=utf-8",
  ".srt": "application/x-subrip; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".jpg": "image/jpeg",
  ".png": "image/png",
};

export interface Http {
  json(res: ServerResponse, status: number, body: unknown): void;
  readJson(req: IncomingMessage): Promise<Record<string, unknown>>;
}

/** Job kinds a client may queue, with the validation of their parameters. */
const JOB_KINDS = new Set(["conform", "proxies", "transcribe", "cut-preview", "render", "thumbnail", "short-preview", "short-studio-render"]);

/**
 * Serves a file from a project directory with byte ranges (a browser needs them to seek a video).
 * `relative` comes from the URL, so it is resolved and checked against the project root.
 */
export async function serveProjectFile(req: IncomingMessage, res: ServerResponse, root: string, relative: string, download?: string): Promise<void> {
  const target = path.resolve(root, relative);
  if (target !== root && !target.startsWith(root + path.sep)) throw new HttpError(404, "not_found");
  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile()) throw new HttpError(404, "not_found");
  const type = MEDIA_TYPES[path.extname(target)] ?? "application/octet-stream";
  // A file whose address names its version (`?v=` of the editing copies, the folder of an export, which is the id of the render) never changes under that address.
  const versioned = new URL(req.url ?? "/", "http://localhost").searchParams.has("v") || /^exports\//.test(path.relative(root, target));
  const headers: Record<string, string | number> = { "content-type": type, "accept-ranges": "bytes", "cache-control": versioned ? "private, max-age=31536000, immutable" : "no-store" };
  if (download) headers["content-disposition"] = `attachment; filename="${download.replace(/[^A-Za-z0-9._-]/g, "_")}"`;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  // a JSON file read whole (the transcript, megabytes of text) goes out gzipped when the client takes it; ranges stay byte ranges of the file
  if (!range && type.startsWith("application/json") && info.size >= GZIP_MIN_BYTES && acceptsEncoding(req, "gzip")) {
    delete headers["accept-ranges"];
    res.writeHead(200, { ...headers, "content-encoding": "gzip", vary: "Accept-Encoding" });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const source = createReadStream(target);
    const packed = createGzip();
    source.on("error", () => res.destroy());
    packed.on("error", () => res.destroy());
    source.pipe(packed).pipe(res);
    return;
  }
  let start = 0;
  let end = info.size - 1;
  if (range) {
    if (range[1] === "" && range[2] !== "") {
      start = Math.max(0, info.size - Number(range[2]));
    } else {
      start = Number(range[1]);
      if (range[2] !== "") end = Math.min(end, Number(range[2]));
    }
    if (start > end || start >= info.size) {
      res.writeHead(416, { "content-range": `bytes */${info.size}` }).end();
      return;
    }
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${info.size}`, "content-length": end - start + 1 });
  } else {
    res.writeHead(200, { ...headers, "content-length": info.size });
  }
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(target, { start, end });
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

/**
 * Server-Sent Events of the jobs of a project: `data: {"jobs":[...]}` straight away, on every change of a job (at most about twice a second
 * while one reports progress) and at least every second while one runs, so the page needs no polling. A comment line every 15 s keeps proxies from
 * closing an idle stream. nginx must not buffer it: `X-Accel-Buffering: no` says so.
 */
function streamJobs(post: PostProduction, req: IncomingMessage, res: ServerResponse, sid: string): void {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  const send = (jobs: unknown): void => void res.write(`data: ${JSON.stringify({ jobs })}\n\n`);
  const current = (): ReturnType<PostProduction["jobs"]["list"]> => post.jobs.list(sid).slice(0, 30);
  send(current());
  const stop = post.jobs.subscribe(sid, send);
  let beat = 0;
  const timer = setInterval(() => {
    beat += 1;
    const jobs = current();
    // the remaining time of a running job moves with the clock, so it is sent again every second even when nothing else changed
    if (jobs.some((job) => job.status === "running")) send(jobs);
    else if (beat % 15 === 0) res.write(": keep-alive\n\n");
  }, 1000);
  const close = (): void => {
    clearInterval(timer);
    stop();
  };
  req.on("close", close);
  res.on("error", close);
}

/** Routes below `/api/sessions/<sid>/project`. The caller has already checked that the token belongs to the host. */
export async function postRoutes(post: PostProduction, http: Http, req: IncomingMessage, res: ServerResponse, sid: string, rest: string[]): Promise<boolean> {
  const method = req.method ?? "GET";
  await post.ready;

  if (rest.length === 0 && method === "POST") {
    const created = await post.store.create(sid);
    await post.autoPrepare(sid).catch((error: unknown) => console.error(`project ${sid}: not prepared by the server: ${error instanceof Error ? error.message : String(error)}`));
    http.json(res, 201, created);
    return true;
  }
  if (rest.length === 0 && method === "GET") {
    const prepare = (): Promise<void> => post.autoPrepare(sid).catch((error: unknown) => console.error(`project ${sid}: not prepared by the server: ${error instanceof Error ? error.message : String(error)}`));
    // a preparation that never started or stopped between the stages (a restart, a full disk) is picked up when the page asks; so is a
    // project the server has not made yet because the call that should have made it was cut off (no-op once anything was queued)
    let stored = await post.store.get(sid);
    if (!stored) {
      await prepare();
      stored = await post.store.require(sid);
    } else if (stored.transcript.status === "none" && (stored.conform.status === "none" || stored.conform.status === "done")) {
      await prepare();
    }
    const project = { ...stored, startNotes: await post.store.startNotes(stored) };
    const free = await freeBytes(post.config.post.dir).catch(() => null);
    const mixStale = await mixIsStale(project, post.store.dir(sid)).catch(() => false);
    http.json(res, 200, {
      project,
      mixStale,
      outputs: await projectOutputs(project, post.store.dir(sid), post.config.ffprobePath),
      jobs: post.jobs.list(sid).slice(0, 30),
      disk: { freeBytes: free, minFreeBytes: post.config.post.minFreeBytes },
      settings: { renderCalibration: post.jobs.calibration.value(), loudnessLufs: post.config.post.loudnessLufs, truePeakDb: post.config.post.truePeakDb, retention: post.config.post.retention, autoPrepare: post.config.post.autoPrepare, studioRender: post.config.post.studio !== null, llm: post.config.post.llm !== null, llmRemote: post.config.post.llm !== null && llmTransport(post.config.post.llm.url ?? "")?.local !== true },
    });
    return true;
  }
  if (rest[0] === "events" && rest.length === 1 && method === "GET") {
    await post.store.require(sid);
    streamJobs(post, req, res, sid);
    return true;
  }
  if (rest[0] === "jobs") {
    if (rest.length === 1 && method === "GET") {
      http.json(res, 200, { jobs: post.jobs.list(sid) });
      return true;
    }
    if (rest.length === 1 && method === "POST") {
      await post.store.require(sid);
      const body = await http.readJson(req);
      const kind = v.str(body.kind, "kind", 40);
      if (!JOB_KINDS.has(kind)) throw new HttpError(400, "unknown_job_kind", { kind });
      const params = body.params === undefined ? {} : v.asObject(body.params);
      if (kind === "conform") {
        // a preparation: the audio stage, then the server queues the transcript in `lang` and the video proxies
        if (params.chain !== undefined && typeof params.chain !== "boolean") throw new HttpError(400, "invalid_field", { field: "chain" });
        if (params.lang !== undefined && typeof params.lang !== "string") throw new HttpError(400, "invalid_field", { field: "lang" });
      }
      if (kind === "thumbnail") {
        if (typeof params.atMs !== "number" || !(params.atMs >= 0)) throw new HttpError(400, "invalid_field", { field: "atMs" });
        if (params.kind !== undefined && params.kind !== "video" && params.kind !== "short") throw new HttpError(400, "invalid_field", { field: "kind" });
        if (params.text !== undefined && typeof params.text !== "string") throw new HttpError(400, "invalid_field", { field: "text" });
      }
      if (kind === "short-preview") {
        // the rough cut of a short: the clip id names the file, the segments are what it plays, in this order
        const project = await post.store.require(sid);
        if (typeof params.clip !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(params.clip)) throw new HttpError(400, "invalid_field", { field: "clip" });
        try {
          parseSegments(params.segments, project.durationMs);
        } catch {
          throw new HttpError(400, "invalid_field", { field: "segments" });
        }
      }
      if (kind === "short-studio-render") {
        // the full edit of an approved short: off unless the server names a renderer, a picture is needed, and the short must be one the host approved
        if (post.config.post.studio === null) throw new HttpError(409, "studio_render_off");
        const project = await post.store.require(sid);
        if (!project.sources.some((source) => source.hasVideo && source.width !== null)) throw new HttpError(409, "no_picture");
        if (typeof params.clip !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(params.clip)) throw new HttpError(400, "invalid_field", { field: "clip" });
        if (!(await readClips(post.store.dir(sid))).clips.some((clip) => clip.id === params.clip)) throw new HttpError(404, "clip_not_found");
        if (params.card3d !== undefined && typeof params.card3d !== "boolean") throw new HttpError(400, "invalid_field", { field: "card3d" });
        for (const key of Object.keys(params)) if (key !== "clip" && key !== "card3d") throw new HttpError(400, "invalid_field", { field: key });
      }
      if (kind === "render") {
        if (!presetById(String(params.preset))) throw new HttpError(400, "invalid_field", { field: "preset" });
        if (params.captions !== undefined && params.captions !== false) {
          const captions = typeof params.captions === "object" && params.captions !== null ? (params.captions as Record<string, unknown>) : { style: "clean" };
          if (typeof captions.style !== "string" || !captionStyleById(captions.style)) throw new HttpError(400, "invalid_field", { field: "captions" });
          for (const key of Object.keys(captions)) if (!["style", "position", "highlight"].includes(key)) throw new HttpError(400, "invalid_field", { field: "captions" });
          if (captions.position !== undefined && !(CAPTION_POSITIONS as readonly unknown[]).includes(captions.position)) throw new HttpError(400, "invalid_field", { field: "captions.position" });
          if (captions.highlight !== undefined) {
            try {
              parseColor(captions.highlight, "captions.highlight");
            } catch {
              throw new HttpError(400, "invalid_field", { field: "captions.highlight" });
            }
          }
        }
        try {
          parseEffects(params.effects);
        } catch {
          throw new HttpError(400, "invalid_field", { field: "effects" });
        }
        if (params.clean !== undefined && params.clean !== null) {
          const c = params.clean as Record<string, unknown>;
          if (typeof c !== "object" || (c.bleedGateDb !== undefined && !(typeof c.bleedGateDb === "number" && c.bleedGateDb >= -90 && c.bleedGateDb < 0))) throw new HttpError(400, "invalid_field", { field: "clean" });
          if (c.denoise === true && !(await stat(path.join(post.config.post.modelsDir, "rnnoise", "bd.rnnn")).then(() => true, () => false))) throw new HttpError(409, "denoise_model_missing");
        }
        if (params.segments !== undefined) {
          // a short of several excerpts: they play in this order and replace `range`
          if (params.range !== undefined) throw new HttpError(400, "invalid_field", { field: "segments" });
          try {
            parseSegments(params.segments, (await post.store.require(sid)).durationMs);
          } catch {
            throw new HttpError(400, "invalid_field", { field: "segments" });
          }
        }
        if (params.range !== undefined) {
          const r = params.range as Record<string, unknown> | null;
          if (!r || typeof r.s !== "number" || typeof r.e !== "number" || !(r.s >= 0 && r.e > r.s)) throw new HttpError(400, "invalid_field", { field: "range" });
        }
        if (params.lufs !== undefined && !(typeof params.lufs === "number" && params.lufs >= -40 && params.lufs <= -5)) throw new HttpError(400, "invalid_field", { field: "lufs" });
        if (params.truePeakDb !== undefined && !(typeof params.truePeakDb === "number" && params.truePeakDb >= -9 && params.truePeakDb <= 0)) throw new HttpError(400, "invalid_field", { field: "truePeakDb" });
      }
      const project = await post.store.require(sid);
      const estimateMs = estimateJobMs(kind, params, project.durationMs, await readEdl(post.store.dir(sid)));
      http.json(res, 202, await post.jobs.enqueue(sid, kind, params, estimateMs));
      return true;
    }
    const id = v.id(rest[1], "jobId");
    if (rest.length === 2 && method === "GET") {
      const job = post.jobs.get(sid, id);
      if (!job) throw new HttpError(404, "job_not_found");
      http.json(res, 200, job);
      return true;
    }
    if (rest.length === 3 && rest[2] === "cancel" && method === "POST") {
      http.json(res, 200, await post.jobs.cancel(sid, id));
      return true;
    }
  }
  if (rest[0] === "transcript" && rest.length <= 2 && (method === "GET" || method === "HEAD")) {
    await post.store.require(sid);
    const file = path.join(post.store.dir(sid), TRANSCRIPT_FILE);
    if (rest.length === 1) {
      await serveProjectFile(req, res, post.store.dir(sid), TRANSCRIPT_FILE);
      return true;
    }
    const format = rest[1];
    if (format === "partial") {
      // what a running transcript job has so far (404 when none runs), from word `since` on: never a source for exports, the finished transcript replaces it
      const since = Number(new URL(req.url ?? "/", "http://localhost").searchParams.get("since") ?? 0);
      const live = livePartial(sid, Number.isSafeInteger(since) && since > 0 ? since : 0);
      if (!live) throw new HttpError(404, "not_found");
      http.json(res, 200, live);
      return true;
    }
    if (format !== "srt" && format !== "vtt" && format !== "txt") throw new HttpError(404, "not_found");
    const transcript = await readFile(file, "utf8").then((text) => JSON.parse(text) as TranscriptFile, () => null);
    if (!transcript) throw new HttpError(404, "transcript_not_found");
    const url = new URL(req.url ?? "/", "http://localhost");
    const speakers = url.searchParams.get("speakers") !== "0";
    const names = new Map(transcript.speakers.map((speaker) => [speaker.pid, speaker.name]));
    const nameOf = (pid: string): string => names.get(pid) ?? pid;
    let body: string;
    if (format === "txt") {
      body = toTxt(transcript.words, nameOf);
    } else {
      const cues = buildCues(transcript.words, nameOf);
      body = format === "srt" ? toSrt(cues, speakers) : toVtt(cues, speakers);
      const problems = format === "srt" ? validateSrt(body) : validateVtt(body);
      if (problems.length > 0) throw new HttpError(500, "invalid_export", { problems: problems.slice(0, 3) });
    }
    res.writeHead(200, {
      "content-type": MEDIA_TYPES[`.${format}`] ?? "text/plain",
      "content-disposition": `attachment; filename="transcript.${format}"`,
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }
  if (rest[0] === "edl" && rest.length === 1) {
    const project = await post.store.require(sid);
    if (method === "GET") {
      http.json(res, 200, await readEdl(post.store.dir(sid)));
      return true;
    }
    if (method === "PUT") {
      const body = await http.readJson(req);
      const baseRev = v.nonNegativeInt(body.baseRev, "baseRev");
      http.json(res, 200, await saveEdl(post.store.dir(sid), baseRev, parseRanges(body.removed, project.durationMs)));
      return true;
    }
  }
  if (await handlePublishRoutes(post, sid, rest, method, req, res, http)) return true;
  if (rest[0] === "scenes" && rest[1] === "suggest" && rest.length === 2 && (method === "POST" || method === "GET")) {
    // a read shows the kept answer and the estimate; only a POST with `llm: true` can reach the model
    http.json(res, 200, await suggestScenePlan(post, sid, method === "POST" && (await http.readJson(req)).llm === true, method === "GET"));
    return true;
  }
  if (rest[0] === "scenes" && rest.length === 1) {
    const project = await post.store.require(sid);
    const dir = post.store.dir(sid);
    if (method === "PUT") {
      const body = await http.readJson(req);
      await saveScenes(dir, v.nonNegativeInt(body.baseRev, "baseRev"), parseScenes(body));
    }
    if (method === "GET" || method === "PUT") {
      const file = await readScenes(dir);
      const scenes = await resolveScenes(project, dir, file.plan).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(409, "not_prepared");
        throw error;
      });
      http.json(res, 200, { ...file, scenes, sources: layoutSources(project) });
      return true;
    }
  }
  if (rest[0] === "silences" && rest.length === 1 && method === "GET") {
    const project = await post.store.require(sid);
    const url = new URL(req.url ?? "/", "http://localhost");
    const number = (name: string, fallback: number, min: number, max: number): number => {
      const raw = url.searchParams.get(name);
      const value = raw === null ? fallback : Number(raw);
      if (!Number.isFinite(value) || value < min || value > max) throw new HttpError(400, "invalid_field", { field: name });
      return value;
    };
    const options = {
      ...DEFAULT_SILENCE,
      minSilenceMs: number("minSilenceMs", DEFAULT_SILENCE.minSilenceMs, 200, 60_000),
      keepMs: number("keepMs", DEFAULT_SILENCE.keepMs, 0, 5000),
      edgeMs: number("edgeMs", DEFAULT_SILENCE.edgeMs, 0, 1000),
    };
    const levels = [...(await microphoneLevels(project, post.store.dir(sid))).levels.values()];
    if (levels.length === 0) throw new HttpError(409, "not_prepared");
    http.json(res, 200, { options, silences: detectSilences(levels, project.durationMs, options) });
    return true;
  }
  if (rest[0] === "audio" && rest[1] === "denoise-model" && rest.length === 2 && method === "POST") {
    await post.store.require(sid);
    // the only network call of post-production besides the speech model: the host asks for it explicitly
    await ensureRnnoiseModel(post.config.post.modelsDir);
    http.json(res, 200, { ok: true });
    return true;
  }
  if (rest[0] === "exports") {
    await post.store.require(sid);
    if (rest.length === 1 && method === "GET") {
      http.json(res, 200, { exports: await listExportsWithFiles(post.store.dir(sid)) });
      return true;
    }
    if (rest.length === 2 && method === "DELETE") {
      if (!(await removeExport(post.store.dir(sid), v.id(rest[1], "exportId")))) throw new HttpError(404, "export_not_found");
      http.json(res, 200, { exports: await listExportsWithFiles(post.store.dir(sid)) });
      return true;
    }
  }
  if (rest[0] === "cache" && rest.length === 1 && method === "DELETE") {
    const body = await http.readJson(req);
    const scope = body.scope === "all" ? "all" : "proxies";
    const running = post.jobs.list(sid).some((job) => job.status === "running" || job.status === "queued");
    if (running) throw new HttpError(409, "jobs_active");
    await post.store.dropIntermediates(sid, scope);
    http.json(res, 200, await post.store.require(sid));
    return true;
  }
  if (rest[0] === "media" && rest.length > 1 && (method === "GET" || method === "HEAD")) {
    await post.store.require(sid);
    let relative: string;
    try {
      relative = decodeURIComponent(rest.slice(1).join("/"));
    } catch {
      throw new HttpError(400, "bad_path");
    }
    await serveProjectFile(req, res, post.store.dir(sid), relative);
    return true;
  }
  return false;
}

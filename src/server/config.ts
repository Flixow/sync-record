import path from "node:path";
import { readFileSync } from "node:fs";
import { DEFAULT_CALL_TOKEN_TTL_SECONDS, livekitOrigins, type LivekitSettings } from "./livekit.js";
import { telemetryOrigin, type TelemetrySettings } from "./telemetry.js";
import { MAX_JOINS_PER_SESSION } from "../shared/protocol.js";
import { DEFAULT_ANTHROPIC_MODEL, DEFAULT_ANTHROPIC_URL, DEFAULT_LLM_TIMEOUT_MS, DEFAULT_SHORTS_TIMEOUT_MS, LLM_PROVIDER_NAMES, llmTransport, type LlmProviderName, type LlmSettings } from "./post/llm.js";

export type StorageDriverName = "local" | "s3";

export interface S3Config {
  endpoint: string | undefined;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface Config {
  host: string;
  port: number;
  tokenSecret: string;
  createKey: string | null;
  tokenTtlMs: number;
  /** How long an invite token (the link the host shares) stays valid. Participant tokens use `tokenTtlMs`. */
  inviteTtlMs: number;
  /** Absolute cap on a participant token's life, counted from its first issue (or the last revocation/claim): renewal never goes past it. */
  tokenMaxLifetimeMs: number;
  /** How many joins one invite link allows before it is used up. */
  inviteMaxUses: number;
  /** New sessions start with the lobby on (joins wait for the host) when true. The host can switch it per session. */
  lobbyDefault: boolean;
  /** New sessions start with auto take on: the host's client starts the first take when a second person is in the call. */
  autoTakeDefault: boolean;
  /** Rate limits on join, call-token and create-session (in memory, per collector process). */
  rateLimit: boolean;
  /** Believe the left-most X-Forwarded-For entry as the client address. Only behind a reverse proxy that sets it. */
  trustProxy: boolean;
  maxUploadBytes: number;
  storageDriver: StorageDriverName;
  localDir: string;
  s3: S3Config | null;
  ffmpegPath: string;
  ffprobePath: string;
  webDir: string;
  version: string;
  /** Optional telemetry; null (off) unless POSTHOG_KEY and POSTHOG_HOST are both set. */
  telemetry: TelemetrySettings | null;
  /** Optional in-product call on LiveKit; null (off) unless LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are all set. */
  call: LivekitSettings | null;
  post: PostConfig;
}

/** Settings of the post-production side (conform, transcripts, renders). Everything runs on this machine. */
export interface PostConfig {
  /** Directory for projects, intermediates and exports. Always a local directory, whatever the storage driver. */
  dir: string;
  /** How many heavy jobs run at once. */
  concurrency: number;
  /** Unix niceness of every child process a job starts (0 to 19). */
  nice: number;
  /** Threads for ffmpeg and for each speech decoder; 0 picks min(4, cpus) for ffmpeg and a share of the CPUs for speech (see `planAsr`). */
  threads: number;
  /** The server prepares an ended session by itself (the audio stage, then the transcript and the video proxies), page open or not. */
  autoPrepare: boolean;
  /** The language of a transcript the server starts by itself (`POST_TRANSCRIPT_LANG`): `auto` or a language code. */
  transcriptLang: string;
  /** A job refuses to start when the post directory has less free space than this. */
  minFreeBytes: number;
  /** While any session has a running take, queued heavy jobs wait (running ones are not touched): the media server and the jobs share a CPU. */
  holdDuringTake: boolean;
  /** keep-exports: proxies are deleted once an export finished; keep-all: nothing is deleted automatically. */
  retention: "keep-exports" | "keep-all";
  /** Target loudness of exports, LUFS integrated. */
  loudnessLufs: number;
  /** True-peak ceiling of exports, dBTP. */
  truePeakDb: number;
  /** Directory where speech models are downloaded to on first use (never inside the repository). */
  modelsDir: string;
  asr: { python: string; model: string | null; computeType: string; workers: number };
  /** Optional language model (a local llama.cpp server, an OMP gateway, any OpenAI-compatible service). Null (the default) keeps every feature on its built-in heuristics. */
  llm: null | LlmSettings;
  /** The studio render of a short (Remotion, with the 3D card): null (the default) means the feature is off and nothing in the pages mentions it. */
  studio: null | StudioRenderSettings;
}

/** What names and bounds the renderer of the full edit of a short (docs/shorts.md, "The full edit"). */
export interface StudioRenderSettings {
  /** The command that renders one job directory: this argv plus the job directory as the last argument (split on spaces, no shell). */
  command: string[];
  /** The render is stopped and the job fails with the reason `timeout` after this long. */
  timeoutMs: number;
  /** The end card: the show name, the line under it and the colours. */
  brand: { name: string; callToAction: string; accent: string; background: string };
}

type Env = Record<string, string | undefined>;

/** Hosts that only this machine can reach. Anything else is exposed to a network. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127(\.\d{1,3}){3}$/.test(bare);
}

/** Warnings to print once at startup (the process prints them; a function so that it can be tested). */
export function startupWarnings(config: Pick<Config, "host" | "createKey" | "call">): string[] {
  const warnings: string[] = [];
  if (config.call === null) {
    warnings.push(
      "warning: the conversation is off (LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are not all set): participants are recorded but cannot see or hear each other, and the room page says so.",
    );
  }
  if (!isLoopbackHost(config.host) && config.createKey === null) {
    warnings.push(
      `warning: HOST=${config.host} is reachable from outside and SESSION_CREATE_KEY is not set: anybody who can reach this server can create sessions (and use your media server minutes). Set SESSION_CREATE_KEY.`,
    );
  }
  return warnings;
}

function text(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function integer(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = text(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** CTranslate2 compute types (faster-whisper `compute_type`); the engine checks what the CPU supports. */
const COMPUTE_TYPES = ["default", "auto", "int8", "int8_float32", "int8_float16", "int8_bfloat16", "int16", "float16", "bfloat16", "float32"];

function computeType(value: string): string {
  if (!COMPUTE_TYPES.includes(value)) throw new Error(`ASR_COMPUTE_TYPE must be one of ${COMPUTE_TYPES.join(", ")}`);
  return value;
}

/** `on` or `off`; anything else is a configuration error rather than a silent default. */
function onOff(env: Env, key: string, fallback: boolean): boolean {
  const raw = text(env, key)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (raw === "on") return true;
  if (raw === "off") return false;
  throw new Error(`${key} must be 'on' or 'off'`);
}

/** The language of a transcript the server starts by itself: `auto` (detected from the first minutes) or a language code such as `pl`. */
function transcriptLang(env: Env): string {
  const raw = text(env, "POST_TRANSCRIPT_LANG")?.toLowerCase() ?? "auto";
  if (raw !== "auto" && !/^[a-z]{2,3}$/.test(raw)) throw new Error("POST_TRANSCRIPT_LANG must be 'auto' or a language code such as 'pl'");
  return raw;
}

const HEX_COLOUR = /^#[0-9A-Fa-f]{6}$/;

function colour(env: Env, key: string, fallback: string): string {
  const raw = text(env, key);
  if (raw === undefined) return fallback;
  if (!HEX_COLOUR.test(raw)) throw new Error(`${key} must be a colour like #F4B860`);
  return raw;
}

/** The studio render is off unless STUDIO_RENDER_COMMAND names the renderer. */
function loadStudio(env: Env): null | StudioRenderSettings {
  const command = text(env, "STUDIO_RENDER_COMMAND");
  if (command === undefined) return null;
  const callToAction = text(env, "STUDIO_BRAND_CALL_TO_ACTION") ?? "";
  const name = text(env, "STUDIO_BRAND_NAME") ?? "SyncRecord";
  if (name.length > 60 || callToAction.length > 90) throw new Error("STUDIO_BRAND_NAME is at most 60 and STUDIO_BRAND_CALL_TO_ACTION at most 90 characters");
  return {
    command: command.split(/\s+/),
    timeoutMs: Math.round(number(env, "STUDIO_RENDER_TIMEOUT_MIN", 30, 0.01, 240) * 60_000),
    brand: { name, callToAction, accent: colour(env, "STUDIO_BRAND_ACCENT", "#F4B860"), background: colour(env, "STUDIO_BRAND_BACKGROUND", "#0D0D10") },
  };
}

function number(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = text(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${key} must be a number between ${min} and ${max}`);
  }
  return value;
}

/** `LLM_PRICE_INPUT_USD_PER_MTOK` and `LLM_PRICE_OUTPUT_USD_PER_MTOK`: what the host pays per million tokens; nothing when neither is set. */
function llmPrice(env: Env): Pick<LlmSettings, "priceInUsdPerMTok" | "priceOutUsdPerMTok"> {
  const input = text(env, "LLM_PRICE_INPUT_USD_PER_MTOK");
  const output = text(env, "LLM_PRICE_OUTPUT_USD_PER_MTOK");
  if (input === undefined && output === undefined) return {};
  if (input === undefined || output === undefined) throw new Error("set both LLM_PRICE_INPUT_USD_PER_MTOK and LLM_PRICE_OUTPUT_USD_PER_MTOK, or neither");
  return { priceInUsdPerMTok: number(env, "LLM_PRICE_INPUT_USD_PER_MTOK", 0, 0, 10_000), priceOutUsdPerMTok: number(env, "LLM_PRICE_OUTPUT_USD_PER_MTOK", 0, 0, 10_000) };
}

/**
 * The language model settings; null when no model is configured: `LLM_URL` is empty, or (`LLM_PROVIDER=anthropic`) there is no
 * key. A key comes from `LLM_API_KEY` or from the file `LLM_API_KEY_FILE` (a Docker or Kubernetes secret), never both; for
 * `anthropic` `ANTHROPIC_API_KEY` is the last resort. Only `anthropic` can be on without `LLM_URL` (it is then the Anthropic
 * API, https://api.anthropic.com). A key is only ever sent over https or a path that is encrypted anyway.
 */
function loadLlm(env: Env): LlmSettings | null {
  const providerRaw = text(env, "LLM_PROVIDER") ?? "openai-compatible";
  const urlRaw = text(env, "LLM_URL");
  if (urlRaw === undefined && providerRaw !== "anthropic") return null;
  const url = urlRaw ?? DEFAULT_ANTHROPIC_URL;
  const transport = llmTransport(url);
  if (transport === null) throw new Error("LLM_URL must be an http or https URL");
  if (!(LLM_PROVIDER_NAMES as readonly string[]).includes(providerRaw)) throw new Error(`LLM_PROVIDER must be one of ${LLM_PROVIDER_NAMES.join(", ")}`);
  const provider = providerRaw as LlmProviderName;
  const keyFile = text(env, "LLM_API_KEY_FILE");
  if (keyFile !== undefined && text(env, "LLM_API_KEY") !== undefined) throw new Error("set LLM_API_KEY or LLM_API_KEY_FILE, not both");
  let apiKey = text(env, "LLM_API_KEY") ?? null;
  if (keyFile !== undefined) {
    try {
      apiKey = readFileSync(keyFile, "utf8").trim() || null;
    } catch {
      throw new Error("LLM_API_KEY_FILE cannot be read");
    }
  }
  if (provider === "anthropic") {
    apiKey ??= text(env, "ANTHROPIC_API_KEY") ?? null;
    // no key, no request: the model stays off and every feature keeps its built-in rules
    if (apiKey === null) return null;
  }
  const model = text(env, "LLM_MODEL");
  if (provider === "omp-gateway") {
    if (apiKey === null) throw new Error("LLM_PROVIDER=omp-gateway needs LLM_API_KEY or LLM_API_KEY_FILE (the gateway client token)");
    if (model === undefined) throw new Error("LLM_PROVIDER=omp-gateway needs LLM_MODEL (a provider/model id or a role such as @smol)");
  }
  if (apiKey !== null && !transport.protectedPath) throw new Error("the model key would be sent unencrypted: use an https LLM_URL, a loopback or Tailscale address");
  return {
    url,
    model: model ?? (provider === "anthropic" ? DEFAULT_ANTHROPIC_MODEL : "default"),
    timeoutMs: integer(env, "LLM_TIMEOUT_MS", DEFAULT_LLM_TIMEOUT_MS, 1000, 600_000),
    shortsTimeoutMs: integer(env, "SHORTS_TIMEOUT_MS", DEFAULT_SHORTS_TIMEOUT_MS, 1000, 600_000),
    provider,
    apiKey,
    // the price shown before a priced click: both or neither, so a half-set price cannot give a wrong total
    ...llmPrice(env),
  };
}

/** Reads the whole configuration from environment variables. Throws a readable error when it is unusable. */
/** Both variables or neither; a host that is not https (or this machine) is a configuration error, not a silent off. */
function loadTelemetry(env: Env): TelemetrySettings | null {
  const key = text(env, "POSTHOG_KEY");
  const host = text(env, "POSTHOG_HOST");
  if (key === undefined || host === undefined) return null;
  const origin = telemetryOrigin(host);
  if (origin === null) throw new Error("POSTHOG_HOST must be an https:// origin (http only for localhost)");
  return { key, host: origin };
}

/** All three variables or none: a half-configured call is a configuration error, not a silent off. */
function loadCall(env: Env): LivekitSettings | null {
  const url = text(env, "LIVEKIT_URL");
  const apiKey = text(env, "LIVEKIT_API_KEY");
  const apiSecret = text(env, "LIVEKIT_API_SECRET");
  if (url === undefined && apiKey === undefined && apiSecret === undefined) return null;
  if (url === undefined || apiKey === undefined || apiSecret === undefined) {
    throw new Error("LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set together");
  }
  if (livekitOrigins(url) === null) throw new Error("LIVEKIT_URL must be a wss:// URL without a path (ws:// only for localhost)");
  if (apiSecret.length < 32) throw new Error("LIVEKIT_API_SECRET must be at least 32 characters");
  return { url: url.replace(/\/$/, ""), apiKey, apiSecret, tokenTtlSeconds: integer(env, "LIVEKIT_TOKEN_TTL_SECONDS", DEFAULT_CALL_TOKEN_TTL_SECONDS, 60, 3600) };
}

export function loadConfig(env: Env = process.env): Config {
  const tokenSecret = text(env, "TOKEN_SIGNING_SECRET");
  if (!tokenSecret || tokenSecret.length < 16) {
    throw new Error("TOKEN_SIGNING_SECRET is required and must be at least 16 characters");
  }

  const driverRaw = text(env, "STORAGE_DRIVER") ?? "local";
  if (driverRaw !== "local" && driverRaw !== "s3") {
    throw new Error("STORAGE_DRIVER must be 'local' or 's3'");
  }

  let s3: S3Config | null = null;
  if (driverRaw === "s3") {
    const bucket = text(env, "S3_BUCKET");
    const accessKeyId = text(env, "S3_ACCESS_KEY_ID");
    const secretAccessKey = text(env, "S3_SECRET_ACCESS_KEY");
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error("STORAGE_DRIVER=s3 needs S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY");
    }
    s3 = {
      endpoint: text(env, "S3_ENDPOINT"),
      region: text(env, "S3_REGION") ?? "us-east-1",
      bucket,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: text(env, "S3_FORCE_PATH_STYLE") === "true",
    };
  }

  const localDir = path.resolve(text(env, "STORAGE_LOCAL_DIR") ?? "./data");
  const retention = text(env, "POST_RETENTION") ?? "keep-exports";
  if (retention !== "keep-exports" && retention !== "keep-all") {
    throw new Error("POST_RETENTION must be 'keep-exports' or 'keep-all'");
  }
  const postDir = path.resolve(text(env, "POST_DIR") ?? (driverRaw === "local" ? path.join(localDir, "post") : "./post"));

  return {
    host: text(env, "HOST") ?? "127.0.0.1",
    port: integer(env, "PORT", 8080, 0, 65535),
    tokenSecret,
    createKey: text(env, "SESSION_CREATE_KEY") ?? null,
    tokenTtlMs: integer(env, "TOKEN_TTL_HOURS", 72, 1, 24 * 365) * 3_600_000,
    inviteTtlMs: integer(env, "INVITE_TTL_HOURS", 168, 1, 24 * 365) * 3_600_000,
    tokenMaxLifetimeMs: integer(env, "TOKEN_MAX_LIFETIME_HOURS", 14 * 24, 1, 24 * 365) * 3_600_000,
    inviteMaxUses: integer(env, "INVITE_MAX_USES", MAX_JOINS_PER_SESSION, 1, 1000),
    lobbyDefault: onOff(env, "LOBBY_DEFAULT", true),
    autoTakeDefault: onOff(env, "AUTO_TAKE_DEFAULT", true),
    rateLimit: onOff(env, "RATE_LIMIT", true),
    trustProxy: onOff(env, "TRUST_PROXY", false),
    maxUploadBytes: integer(env, "MAX_UPLOAD_BYTES", 16 * 1024 * 1024, 1024, 256 * 1024 * 1024),
    storageDriver: driverRaw,
    localDir,
    s3,
    ffmpegPath: text(env, "FFMPEG_PATH") ?? "ffmpeg",
    ffprobePath: text(env, "FFPROBE_PATH") ?? "ffprobe",
    webDir: path.resolve(text(env, "WEB_DIR") ?? "./dist/web"),
    version: text(env, "APP_VERSION") ?? "0.1.0",
    telemetry: loadTelemetry(env),
    call: loadCall(env),
    post: {
      dir: postDir,
      concurrency: integer(env, "POST_CONCURRENCY", 1, 1, 8),
      nice: integer(env, "POST_NICE", 10, 0, 19),
      threads: integer(env, "POST_THREADS", 0, 0, 64),
      autoPrepare: onOff(env, "POST_AUTO_PREPARE", true),
      transcriptLang: transcriptLang(env),
      minFreeBytes: integer(env, "POST_MIN_FREE_GB", 10, 0, 100_000) * 1024 ** 3,
      holdDuringTake: onOff(env, "POST_HOLD_DURING_TAKE", true),
      retention,
      loudnessLufs: number(env, "LOUDNESS_LUFS", -16, -40, -5),
      truePeakDb: number(env, "TRUE_PEAK_DBTP", -1, -9, 0),
      modelsDir: path.resolve(text(env, "MODELS_DIR") ?? path.join(postDir, "models")),
      asr: {
        python: text(env, "ASR_PYTHON") ?? "python3",
        model: text(env, "ASR_MODEL") ?? null,
        computeType: computeType(text(env, "ASR_COMPUTE_TYPE") ?? "int8"),
        workers: integer(env, "ASR_WORKERS", 0, 0, 4),
      },
      llm: loadLlm(env),
      studio: loadStudio(env),
    },
  };
}

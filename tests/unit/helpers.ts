import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp, type App, type AppOptions } from "../../src/server/app.js";
import { loadConfig, type Config } from "../../src/server/config.js";
import { CallAdminError, type CallAdmin, type CallParticipantInfo } from "../../src/server/livekit-admin.js";
import { LocalStorage } from "../../src/server/storage/local.js";
import type { ServerEvent } from "../../src/shared/protocol.js";
import type { AsrEngine } from "../../src/server/post/asr.js";

export const SECRET = "unit-test-secret-0123456789";

export function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function testConfig(dir: string, extra: Record<string, string> = {}): Config {
  return loadConfig({ TOKEN_SIGNING_SECRET: SECRET, STORAGE_LOCAL_DIR: dir, PORT: "0", WEB_DIR: path.join(dir, "web"), ...extra });
}

export interface TestServer {
  app: App;
  base: string;
  dir: string;
  storage: LocalStorage;
  close: () => Promise<void>;
}

/**
 * The lobby is off here unless a test asks for it: most tests are about recording, and a joiner who waits to be admitted is
 * a different story told in tests/unit/lobby-and-seats.test.ts.
 */
export async function startServer(extra: Record<string, string> = {}, asr?: AsrEngine, options: AppOptions = {}): Promise<TestServer> {
  const dir = await mkdtemp(path.join(tmpdir(), "syncrecord-unit-"));
  // the server prepares an ended session by itself (POST_AUTO_PREPARE): off here, so a test queues exactly the jobs it names; on where it tests that
  const config = testConfig(dir, { LOBBY_DEFAULT: "off", POST_AUTO_PREPARE: "off", ...extra });
  const storage = new LocalStorage(config.localDir);
  const app = createApp(config, storage, asr, options);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    dir,
    storage,
    close: async () => {
      await app.collector.idle();
      await app.post.close();
      app.collector.close();
      app.server.closeAllConnections();
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
    },
  };
}

export async function api(
  server: TestServer,
  method: string,
  route: string,
  options: { token?: string; json?: unknown; body?: Buffer; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.body) {
    body = new Uint8Array(options.body);
  }
  const response = await fetch(server.base + route, { method, headers, body });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** A real, tiny WebM (Opus) produced by ffmpeg, so the remux path runs on genuine media. */
export function makeWebm(seconds: number): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), "syncrecord-media-"));
  const file = path.join(dir, "sample.webm");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`, "-c:a", "libopus", "-f", "webm", file]);
  return execFileSync("cat", [file], { maxBuffer: 64 * 1024 * 1024 });
}

/** A clock the test moves by hand. */
export function manualClock(start = Date.now()): { now: () => number; advance: (ms: number) => void } {
  let at = start;
  return {
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

export interface EventFeed {
  /** Every event received so far, in order. */
  events: ServerEvent[];
  /** Resolves with the first event (already received or yet to come) the predicate accepts; rejects when the stream ends first. */
  next: (accept: (event: ServerEvent) => boolean) => Promise<ServerEvent>;
  /** True once the server closed the stream. */
  readonly closed: Promise<void>;
  close: () => void;
}

/** Opens `GET /events` as the holder of `token` and parses the server-sent events as they arrive. */
export async function openEvents(server: TestServer, sid: string, token: string): Promise<EventFeed> {
  const controller = new AbortController();
  const response = await fetch(`${server.base}/api/sessions/${sid}/events`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
  if (response.status !== 200 || !response.body) throw new Error(`events answered ${response.status}`);
  const events: ServerEvent[] = [];
  const waiters: { accept: (event: ServerEvent) => boolean; resolve: (event: ServerEvent) => void; reject: (error: Error) => void }[] = [];
  let ended = false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const closed = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut = buffer.indexOf("\n\n");
        while (cut >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          cut = buffer.indexOf("\n\n");
          if (!block.startsWith("data: ")) continue;
          const event = JSON.parse(block.slice(6)) as ServerEvent;
          events.push(event);
          for (const waiter of [...waiters]) {
            if (!waiter.accept(event)) continue;
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(event);
          }
        }
      }
    } catch {
      // aborted by close()
    }
    ended = true;
    for (const waiter of waiters.splice(0)) waiter.reject(new Error("event stream ended"));
  })();
  return {
    events,
    closed,
    next: (accept) => {
      const seen = events.find(accept);
      if (seen) return Promise.resolve(seen);
      if (ended) return Promise.reject(new Error("event stream ended"));
      return new Promise((resolve, reject) => waiters.push({ accept, resolve, reject }));
    },
    close: () => controller.abort(),
  };
}

/** A `CallAdmin` that records what it was asked and answers from a table: the media server of a test. */
export class FakeCallAdmin implements CallAdmin {
  /** Who is in the room, with their microphone. */
  present = new Map<string, CallParticipantInfo["microphone"]>();
  calls: string[] = [];
  failing = false;

  private check(call: string): void {
    this.calls.push(call);
    if (this.failing) throw new CallAdminError("media server down");
  }

  async listParticipants(room: string): Promise<CallParticipantInfo[]> {
    this.check(`list ${room}`);
    return [...this.present].map(([identity, microphone]) => ({ identity, microphone }));
  }

  async muteMicrophone(room: string, identity: string): Promise<boolean> {
    this.check(`mute ${room} ${identity}`);
    if (this.present.get(identity) !== "live") return false;
    this.present.set(identity, "muted");
    return true;
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    this.check(`remove ${room} ${identity}`);
    this.present.delete(identity);
  }
}

export const LIVEKIT_ENV = {
  LIVEKIT_URL: "wss://rtc.example.test",
  LIVEKIT_API_KEY: "APItestkey0001",
  LIVEKIT_API_SECRET: "test-livekit-secret-0123456789abcdef0123",
};

export interface Created {
  sessionId: string;
  participantId: string;
  participantToken: string;
  inviteToken: string;
}

export async function createSession(server: TestServer, name = "Host"): Promise<Created> {
  const created = await api(server, "POST", "/api/sessions", { json: { name } });
  if (created.status !== 201) throw new Error(`create answered ${created.status}`);
  return created.body as unknown as Created;
}

export interface Guest {
  participantId: string;
  participantToken: string;
  status: string;
}

/** Joins through the invite link; the caller checks the status. */
export async function joinAs(server: TestServer, host: Created, name: string, headers: Record<string, string> = {}) {
  const response = await api(server, "POST", `/api/sessions/${host.sessionId}/join`, { token: host.inviteToken, json: { name }, headers });
  return { status: response.status, body: response.body, guest: response.body as unknown as Guest };
}

export const route = (sid: string, rest = ""): string => `/api/sessions/${sid}${rest}`;

/** What a finished "Suggest shorts" run found; the run is the server's (POST starts it, GET follows it), so a test starts it and waits as the page does. */
export interface ShortsOutcome {
  suggestions: { s: number; e: number; title: string; reasons: string[] }[];
  source: string;
  llmUsed: boolean;
  llmAvailable: boolean;
  llmAsked: boolean;
  llmFailure: string | null;
}

/** Starts a run of Suggest shorts on `route` (`/api/sessions/:sid/project/clips/suggest`), follows it until it ends and returns what it found. */
export async function suggestShorts(server: TestServer, route: string, token: string, json: unknown): Promise<ShortsOutcome> {
  const started = await api(server, "POST", route, { token, json });
  if (started.status !== 202) throw new Error(`the run did not start: ${started.status}`);
  for (let i = 0; i < 400; i++) {
    const run = ((await api(server, "GET", route, { token })).body as { run: { status: string; error: string | null; detail: string | null; result: ShortsOutcome | null } | null }).run;
    if (run && run.status !== "running") {
      if (run.status !== "done" || !run.result) throw new Error(`the run failed: ${run.error ?? ""} ${run.detail ?? ""}`);
      return run.result;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the run did not end");
}

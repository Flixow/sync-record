// Test-side handle of the media server that tests/support/livekit-supervisor.mjs runs: kill it like a crash, start it again,
// and look into its rooms (the server's own view of who is connected and who is muted, independent of the collector).
import { RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { E2E_LIVEKIT_KEY, E2E_LIVEKIT_SECRET } from "../../playwright.config.js";

// the supervisor listens on the port next to the signalling port (playwright.config.ts)
const controlPort = Number(process.env.LIVEKIT_E2E_PORT ?? 17880) + 1;
const control = `http://127.0.0.1:${controlPort}`;

async function call(method: "GET" | "POST", route: string): Promise<Response> {
  const response = await fetch(`${control}${route}`, { method, signal: AbortSignal.timeout(30_000) });
  if (method === "POST" && !response.ok) throw new Error(`livekit control ${route}: ${response.status} ${await response.text()}`);
  return response;
}

/** SIGKILL of the media server: connections drop without a goodbye. Resolves when the process is gone. */
export const killLiveKit = async (): Promise<void> => void (await call("POST", "/kill"));

/** Starts the media server again (same port and keys). Resolves when it accepts connections. A no-op when it already runs. */
export const startLiveKit = async (): Promise<void> => void (await call("POST", "/start"));

/** Kill, then start again. */
export async function restartLiveKit(): Promise<void> {
  await killLiveKit();
  await startLiveKit();
}

export const liveKitIsUp = async (): Promise<boolean> => (await call("GET", "/health")).ok;

/** The room name of a session on the media server (ADR 0001, D2). */
export const callRoom = (sessionId: string): string => `sr-${sessionId}`;

export interface RoomMember {
  identity: string;
  /** The server's view of the published microphone: not published, publishing, or muted. */
  microphone: "none" | "live" | "muted";
}

/** Who the media server itself lists in the call of a session, with the state of their microphone. Empty when the room does not exist. */
export async function liveKitMembers(sessionId: string): Promise<RoomMember[]> {
  const client = new RoomServiceClient(`http://127.0.0.1:${process.env.LIVEKIT_E2E_PORT ?? 17880}`, E2E_LIVEKIT_KEY, E2E_LIVEKIT_SECRET);
  const members = await client.listParticipants(callRoom(sessionId)).catch(() => []);
  return members.map((member) => {
    const microphones = member.tracks.filter((track) => track.source === TrackSource.MICROPHONE);
    return { identity: member.identity, microphone: microphones.length === 0 ? "none" : microphones.some((track) => !track.muted) ? "live" : "muted" };
  });
}

/**
 * Opens the media server's signalling socket with a call token that was issued earlier, as a client that kept a token would when the
 * collector no longer wants its owner in the room. The server accepts any valid token, so the participant shows up in the room until
 * somebody removes them. Resolves when the socket is open; `close` ends it.
 */
export async function connectWithToken(token: string): Promise<{ close: () => void; closed: Promise<void> }> {
  const socket = new WebSocket(`ws://127.0.0.1:${process.env.LIVEKIT_E2E_PORT ?? 17880}/rtc?access_token=${encodeURIComponent(token)}&auto_subscribe=1&sdk=js&version=2.25.0&protocol=16`);
  socket.binaryType = "arraybuffer";
  const closed = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve(), { once: true }));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("the media server refused the signalling socket")), { once: true });
  });
  return { close: () => socket.close(), closed };
}

// Test-side handle of the media server that tests/support/livekit-supervisor.mjs runs: kill it like a crash, start it again.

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

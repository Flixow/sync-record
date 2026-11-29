// Runs the real `livekit-server` for the e2e suite and lets a test kill and restart it mid-take.
// Playwright starts this as a webServer (playwright.config.ts) and ends it with SIGTERM, which ends the media server with it.
//
//   GET  /health   200 while livekit-server accepts connections, 503 otherwise (Playwright waits for the first 200)
//   POST /kill     SIGKILL, like a crashed or OOM-killed server; answers when the process is gone
//   POST /start    starts it again with the same keys and port; answers when it accepts connections
//
// Environment: LIVEKIT_E2E_BIN, LIVEKIT_E2E_PORT (signalling), LIVEKIT_E2E_RTC_TCP_PORT and LIVEKIT_E2E_RTC_UDP_PORT (media),
// LIVEKIT_E2E_CONTROL_PORT, LIVEKIT_E2E_KEY, LIVEKIT_E2E_SECRET. All ports are explicit so that two runs on one machine only
// need different base ports, and a port that is already taken fails the start instead of being answered by somebody else's server.
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const bin = required("LIVEKIT_E2E_BIN");
const port = Number(required("LIVEKIT_E2E_PORT"));
const rtcTcpPort = Number(required("LIVEKIT_E2E_RTC_TCP_PORT"));
const rtcUdpPort = Number(required("LIVEKIT_E2E_RTC_UDP_PORT"));
const controlPort = Number(required("LIVEKIT_E2E_CONTROL_PORT"));
const keys = `${required("LIVEKIT_E2E_KEY")}: ${required("LIVEKIT_E2E_SECRET")}`;

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`livekit-supervisor: ${name} is not set`);
    process.exit(2);
  }
  return value;
}

/** @type {import("node:child_process").ChildProcess | null} */
let child = null;

async function accepts() {
  try {
    return (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

async function start() {
  if (child) return;
  if (await accepts()) throw new Error(`port ${port} is already served by another process; set LIVEKIT_E2E_PORT to a free port`);
  const config = `log_level: warn\nrtc:\n  tcp_port: ${rtcTcpPort}\n  udp_port: ${rtcUdpPort}\n`;
  const started = spawn(bin, ["--config-body", config, "--bind", "127.0.0.1", "--node-ip", "127.0.0.1", "--port", String(port), "--keys", keys], { stdio: "inherit" });
  child = started;
  started.once("exit", () => {
    if (child === started) child = null;
  });
  for (let waited = 0; ; waited += 100) {
    if (child !== started) throw new Error("livekit-server exited while starting (a port of the run is taken?)");
    if (await accepts()) return;
    if (waited >= 20_000) throw new Error("livekit-server did not accept connections within 20 s");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function kill(signal) {
  const running = child;
  if (!running) return;
  const gone = new Promise((resolve) => running.once("exit", resolve));
  running.kill(signal);
  await gone;
}

const control = createServer((request, response) => {
  const reply = (status, body) => response.writeHead(status, { "content-type": "text/plain" }).end(body);
  const route = `${request.method} ${request.url}`;
  const run = async () => {
    if (route === "GET /health") {
      const up = await accepts();
      return reply(up ? 200 : 503, up ? "up" : "down");
    }
    if (route === "POST /kill") {
      await kill("SIGKILL");
      return reply(200, "killed");
    }
    if (route === "POST /start") {
      await start();
      return reply(200, "started");
    }
    return reply(404, "unknown route");
  };
  run().catch((error) => reply(500, String(error)));
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    kill("SIGTERM").finally(() => process.exit(0));
  });
}

await start();
control.listen(controlPort, "127.0.0.1");

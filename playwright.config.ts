import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";
import { resolveLiveKitBin } from "./tests/support/livekit-bin.js";

// The acceptance test starts the built collector on an explicit port with its own
// throw-away data directory, drives two Chromium sessions with fake media devices
// and stops everything again. Build first: `npm run build`.
const port = Number(process.env.E2E_PORT ?? 18750);
export const E2E_DATA_DIR = process.env.E2E_DATA_DIR ?? path.join(tmpdir(), `syncrecord-e2e-${port}`);
/** Signing secret of the throw-away collector. A spec signs its own host token with it (tests that start from a prepared session on disk). */
export const E2E_SECRET = "syncrecord-e2e-signing-secret-0123456789";

// The conversation is part of the product, so every e2e run has a real media server: `livekit-server` is started on loopback with
// throw-away keys by tests/support/livekit-supervisor.mjs (which also lets a test kill and restart it) and the collector is
// configured for it. The binary is LIVEKIT_E2E_BIN or the checksum-verified release that scripts/fetch-livekit-server.sh downloads;
// where neither is possible the run fails with the reason (tests/support/livekit-bin.ts), it never skips the conversation specs.
const livekitBin = resolveLiveKitBin();
const livekitPort = Number(process.env.LIVEKIT_E2E_PORT ?? 17880);
// One base port decides the whole media server: signalling on it, the control port of the supervisor, the media ports next to it.
const livekitControlPort = livekitPort + 1;
export const E2E_LIVEKIT_KEY = "e2elivekitkey";
export const E2E_LIVEKIT_SECRET = "e2e-livekit-secret-0123456789-abcdefghij-throwaway";

// Timeouts. The browser is software-rendered Chromium with fake devices, up to four encoders and a LiveKit room at once; on that
// stack "Start recording" takes about 6 s until the recording badge shows (measured: see the README), so the default 5 s of
// `expect` fails on a healthy page. UI checks get 20 s; the take-start and upload waits that are slower by nature say so in the spec.
// There are no retries: a test that needs one is a flake to fix, not to repeat.
const EXPECT_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 240_000;

export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: TEST_TIMEOUT_MS,
  expect: { timeout: EXPECT_TIMEOUT_MS },
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: process.env.E2E_REPORT_DIR ?? "playwright-report" }]] : "list",
  outputDir: process.env.E2E_OUTPUT_DIR ?? "test-results",
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: [
    {
      command: "node dist/server/index.js",
      url: `http://127.0.0.1:${port}/api/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
      env: {
        HOST: "127.0.0.1",
        PORT: String(port),
        TOKEN_SIGNING_SECRET: E2E_SECRET,
        STORAGE_DRIVER: "local",
        STORAGE_LOCAL_DIR: E2E_DATA_DIR,
        // post-production: a stand-in speech engine and a small disk threshold so a full laptop disk does not fail the run
        ASR_PYTHON: path.resolve("tests/support/fake-asr.sh"),
        POST_MIN_FREE_GB: "0",
        // the full edit of a short: a stand-in worker (the real renderer is the on-demand test tests/unit/studio-render-real.test.ts); the clips spec checks that the page offers it and hides it when the server says it is off
        STUDIO_RENDER_COMMAND: `node ${path.resolve("tests/support/fake-studio-worker.mjs")}`,
        // The page starts the recordings and the transcript by itself by default; the specs drive that chain by clicking so each stage is observed.
        POST_AUTO_PREPARE: "off",
        // The lobby is on by default (ADR 0001, D4); the specs that are not about admission join straight in. A spec that tests the
        // lobby switches it on for its own session (PATCH /api/sessions/:sid/settings as the host).
        LOBBY_DEFAULT: "off",
        // The host's client starts the first take by itself when a second person has a seat (the default). The specs start their takes
        // with the host's click and time it, so it is off here; join.spec.ts switches it on for its own session in the people panel.
        AUTO_TAKE_DEFAULT: "off",
        // Every participant of every spec comes from 127.0.0.1: the per-address limits (10 joins a minute, 10 new sessions an hour) would
        // refuse the later specs of a full run, not abusers. The limits themselves are covered by the collector's unit tests.
        RATE_LIMIT: "off",
        LIVEKIT_URL: `ws://127.0.0.1:${livekitPort}`,
        LIVEKIT_API_KEY: E2E_LIVEKIT_KEY,
        LIVEKIT_API_SECRET: E2E_LIVEKIT_SECRET,
      },
    },
    {
      command: "node tests/support/livekit-supervisor.mjs",
      url: `http://127.0.0.1:${livekitControlPort}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
      env: {
        LIVEKIT_E2E_BIN: livekitBin,
        LIVEKIT_E2E_PORT: String(livekitPort),
        LIVEKIT_E2E_CONTROL_PORT: String(livekitControlPort),
        LIVEKIT_E2E_RTC_TCP_PORT: String(livekitPort + 2),
        LIVEKIT_E2E_RTC_UDP_PORT: String(livekitPort + 3),
        LIVEKIT_E2E_KEY: E2E_LIVEKIT_KEY,
        LIVEKIT_E2E_SECRET: E2E_LIVEKIT_SECRET,
      },
    },
  ],
});

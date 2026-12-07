import path from "node:path";
import { defineConfig } from "@playwright/test";

// Throw-away config for the "before" screenshots of the current production call screen (see run.sh).
// S1127_SRC: a clean export of origin/feat/syncrecord-v1, already built (`npm run build` there), so the shots do not
// contain anything of the redesign prototype that is edited in the worktree at the same time.
const src = process.env.S1127_SRC;
if (!src) throw new Error("S1127_SRC is not set (see run.sh)");
const port = Number(process.env.E2E_PORT ?? 18761);
const lkPort = Number(process.env.LIVEKIT_E2E_PORT ?? 17891);
const dataDir = process.env.E2E_DATA_DIR ?? path.join(process.env.TMPDIR ?? "/nonexistent", `s1127-before-data-${port}`);
const secret = "syncrecord-before-signing-secret-0123456789";
const lkKey = "beforelivekitkey";
const lkSecret = "before-livekit-secret-0123456789-abcdefghij-throwaway";

export default defineConfig({
  testDir: ".",
  testMatch: "shots.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  reporter: "list",
  outputDir: path.join(process.env.TMPDIR ?? ".", "s1127-before-results"),
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: [
    {
      command: "node dist/server/index.js",
      cwd: src,
      url: `http://127.0.0.1:${port}/api/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
      env: {
        HOST: "127.0.0.1",
        PORT: String(port),
        TOKEN_SIGNING_SECRET: secret,
        STORAGE_DRIVER: "local",
        STORAGE_LOCAL_DIR: dataDir,
        ASR_PYTHON: path.join(src, "tests/support/fake-asr.sh"),
        POST_MIN_FREE_GB: "0",
        POST_AUTO_PREPARE: "off",
        LOBBY_DEFAULT: "off",
        AUTO_TAKE_DEFAULT: "off",
        RATE_LIMIT: "off",
        LIVEKIT_URL: `ws://127.0.0.1:${lkPort}`,
        LIVEKIT_API_KEY: lkKey,
        LIVEKIT_API_SECRET: lkSecret,
      },
    },
    {
      command: "node tests/support/livekit-supervisor.mjs",
      cwd: src,
      url: `http://127.0.0.1:${lkPort + 1}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
      env: {
        LIVEKIT_E2E_BIN: process.env.LIVEKIT_E2E_BIN ?? path.join(src, ".cache/livekit/1.13.11-amd64/livekit-server"),
        LIVEKIT_E2E_PORT: String(lkPort),
        LIVEKIT_E2E_CONTROL_PORT: String(lkPort + 1),
        LIVEKIT_E2E_RTC_TCP_PORT: String(lkPort + 2),
        LIVEKIT_E2E_RTC_UDP_PORT: String(lkPort + 3),
        LIVEKIT_E2E_KEY: lkKey,
        LIVEKIT_E2E_SECRET: lkSecret,
      },
    },
  ],
});

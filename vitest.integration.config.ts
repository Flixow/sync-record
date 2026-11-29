import { defineConfig } from "vitest/config";

// Tests that need a real LiveKit server (LIVEKIT_E2E_BIN). Not part of `npm test`; run with `npm run test:integration`.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});

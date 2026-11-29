import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LiveKitBinaryError, resolveLiveKitBin } from "../support/livekit-bin.js";

describe("resolveLiveKitBin", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "livekit-bin-"));
  const executable = path.join(dir, "livekit-server");
  writeFileSync(executable, "#!/bin/sh\n");
  chmodSync(executable, 0o755);
  const plain = path.join(dir, "not-executable");
  writeFileSync(plain, "");
  chmodSync(plain, 0o644);

  it("uses the binary the environment names, on any platform", () => {
    expect(resolveLiveKitBin({ env: { LIVEKIT_E2E_BIN: executable }, platform: "darwin" })).toBe(executable);
  });

  it("fails, naming the variable, when the named file cannot be run", () => {
    expect(() => resolveLiveKitBin({ env: { LIVEKIT_E2E_BIN: plain } })).toThrow(/LIVEKIT_E2E_BIN=.*not-executable is not an executable/);
    expect(() => resolveLiveKitBin({ env: { LIVEKIT_E2E_BIN: path.join(dir, "missing") } })).toThrow(LiveKitBinaryError);
  });

  it("fails with a way forward where the pinned release does not exist, instead of skipping", () => {
    for (const platform of ["darwin", "win32"] as const) {
      expect(() => resolveLiveKitBin({ env: {}, platform })).toThrow(new RegExp(`Linux only \\(this is ${platform}\\).*LIVEKIT_E2E_BIN`));
    }
  });

  it("downloads nothing when the fetch script is missing and says why", () => {
    expect(() => resolveLiveKitBin({ env: {}, platform: "linux", root: dir })).toThrow(/could not fetch livekit-server/);
  });
});

import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";

/** Why there is no media server for the e2e run; thrown, never turned into a skip. */
export class LiveKitBinaryError extends Error {}

/**
 * The `livekit-server` executable the e2e run starts: `LIVEKIT_E2E_BIN` when it is set, else the checksum-verified release that
 * `scripts/fetch-livekit-server.sh` downloads (idempotent, cached in `.cache/livekit`; Linux amd64/arm64 only).
 * Exports the answer back into `LIVEKIT_E2E_BIN` so the Playwright workers (which load the config again) do not run the script twice.
 */
export function resolveLiveKitBin(where: { env?: NodeJS.ProcessEnv; root?: string; platform?: NodeJS.Platform } = {}): string {
  const { env = process.env, root = process.cwd(), platform = process.platform } = where;
  const given = env.LIVEKIT_E2E_BIN;
  if (given) {
    try {
      accessSync(given, constants.X_OK);
    } catch {
      throw new LiveKitBinaryError(`LIVEKIT_E2E_BIN=${given} is not an executable file; point it at a livekit-server binary or unset it to download the pinned release`);
    }
    return given;
  }
  if (platform !== "linux") {
    throw new LiveKitBinaryError(
      `the e2e suite needs a real livekit-server and the pinned release exists for Linux only (this is ${platform}): ` +
        "install one (macOS: `brew install livekit`) and set LIVEKIT_E2E_BIN to its path",
    );
  }
  let bin: string;
  try {
    bin = execFileSync("bash", [path.join(root, "scripts", "fetch-livekit-server.sh")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    throw new LiveKitBinaryError(`could not fetch livekit-server (scripts/fetch-livekit-server.sh): ${stderr || String(error)}. Set LIVEKIT_E2E_BIN to a local binary to run offline`);
  }
  env.LIVEKIT_E2E_BIN = bin;
  return bin;
}

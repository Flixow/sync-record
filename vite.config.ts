import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { defineConfig, type Plugin } from "vite";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".wasm", ".tflite", ".txt"]);
const COMPRESS_MIN_BYTES = 1024;
// Brotli 11 on the 9.5 MB studio WebAssembly takes about 17 s for 12% less than brotli 9 (under 1 s); every page-load file is far below 1 MiB.
const BROTLI_MAX_QUALITY_BYTES = 1 << 20;

/** Writes `<file>.br` and `<file>.gz` next to every compressible file of the build; the collector serves them by `Accept-Encoding`. */
function precompress(): Plugin {
  let outDir = "";
  return {
    name: "syncrecord-precompress",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const entries = await readdir(outDir, { recursive: true, withFileTypes: true });
      const files = entries.filter((entry) => entry.isFile() && COMPRESSIBLE.has(path.extname(entry.name))).map((entry) => path.join(entry.parentPath, entry.name));
      await Promise.all(
        files.map(async (file) => {
          const body = await readFile(file);
          if (body.length < COMPRESS_MIN_BYTES) return;
          const quality = body.length > BROTLI_MAX_QUALITY_BYTES ? 9 : constants.BROTLI_MAX_QUALITY;
          const [br, gz] = await Promise.all([
            brotliAsync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } }),
            gzipAsync(body, { level: constants.Z_BEST_COMPRESSION }),
          ]);
          if (br.length < body.length) await writeFile(`${file}.br`, br);
          if (gz.length < body.length) await writeFile(`${file}.gz`, gz);
        }),
      );
    },
  };
}

// The collector serves the built client from dist/web. In development the Vite
// server proxies the API to a collector started with `npm run dev:server`.
export default defineConfig({
  root: "src/web",
  plugins: [precompress()],
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
    target: "es2023",
    // The LiveKit client (about 580 kB) is its own chunk, downloaded only when someone joins the conversation.
    chunkSizeWarningLimit: 650,
  },
  // The studio worker is a classic worker (the MediaPipe loader uses importScripts); it is a file of this origin, never a blob: URL.
  worker: { format: "iife" },
  server: {
    port: 5173,
    proxy: {
      "/api": process.env.DEV_COLLECTOR_URL ?? "http://127.0.0.1:8080",
    },
  },
});

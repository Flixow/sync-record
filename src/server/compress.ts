import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzip } from "node:zlib";

/** Smaller answers go out as they are: the gzip header and the work cost more than they save. */
export const GZIP_MIN_BYTES = 1024;

/** An explicit `coding;q=0` refuses it even when `*` is accepted; `*` stands only for codings the header does not name (RFC 9110). */
export function acceptsEncoding(req: IncomingMessage | undefined, coding: "gzip" | "br"): boolean {
  const header = req?.headers["accept-encoding"];
  const value = Array.isArray(header) ? header.join(",") : (header ?? "");
  const entries = value.split(",").map((part) => {
    const [name = "", ...params] = part.trim().toLowerCase().split(";");
    return { name: name.trim(), refused: params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param)) };
  });
  const entry = entries.find((item) => item.name === coding) ?? entries.find((item) => item.name === "*");
  return entry !== undefined && !entry.refused;
}

export interface PrecompressedFile {
  path: string;
  size: number;
  encoding: "br" | "gzip";
}

/** The web build (vite.config.ts) writes `<file>.br` and `<file>.gz` next to every static file that compresses; brotli wins when the client takes both. */
export async function precompressedFile(req: IncomingMessage, file: string): Promise<PrecompressedFile | null> {
  for (const [encoding, suffix] of [["br", ".br"], ["gzip", ".gz"]] as const) {
    if (!acceptsEncoding(req, encoding)) continue;
    const info = await stat(file + suffix).catch(() => null);
    if (info?.isFile()) return { path: file + suffix, size: info.size, encoding };
  }
  return null;
}

/**
 * Sends a JSON answer, gzipped when the client takes it and it is over `GZIP_MIN_BYTES` (S-1160: the project, its scenes and the transcript
 * are hundreds of kilobytes to megabytes of text). The compression runs on the thread pool, not on the event loop.
 */
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  const base = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers };
  if (Buffer.byteLength(payload) < GZIP_MIN_BYTES || !acceptsEncoding(res.req, "gzip")) {
    res.writeHead(status, base);
    res.end(payload);
    return;
  }
  gzip(payload, (error, packed) => {
    if (res.destroyed) return;
    if (error) {
      res.writeHead(status, base);
      res.end(payload);
      return;
    }
    res.writeHead(status, { ...base, "content-encoding": "gzip", vary: "Accept-Encoding", "content-length": packed.length });
    res.end(packed);
  });
}

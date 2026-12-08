import type { IncomingMessage, ServerResponse } from "node:http";
import { gzip } from "node:zlib";

/** Smaller answers go out as they are: the gzip header and the work cost more than they save. */
export const GZIP_MIN_BYTES = 1024;

/** Whether the client takes a gzip body (`Accept-Encoding`, without `gzip;q=0`). */
export function acceptsGzip(req: IncomingMessage | undefined): boolean {
  const header = req?.headers["accept-encoding"];
  const value = Array.isArray(header) ? header.join(",") : (header ?? "");
  return value.split(",").some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    return (name === "gzip" || name === "*") && !params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param));
  });
}

/**
 * Sends a JSON answer, gzipped when the client takes it and it is over `GZIP_MIN_BYTES` (S-1160: the project, its scenes and the transcript
 * are hundreds of kilobytes to megabytes of text). The compression runs on the thread pool, not on the event loop.
 */
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  const base = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers };
  if (Buffer.byteLength(payload) < GZIP_MIN_BYTES || !acceptsGzip(res.req)) {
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

import { mkdir, writeFile } from "node:fs/promises";
import { get } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type TestServer } from "./helpers.js";

function raw(url: string, acceptEncoding?: string): Promise<{ headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, { headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks).toString() }));
    }).on("error", reject);
  });
}

describe("static files with build-time compressed variants", () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startServer();
    const assets = path.join(server.dir, "web", "assets");
    await mkdir(assets, { recursive: true });
    await writeFile(path.join(server.dir, "web", "index.html"), "plain-html");
    await writeFile(path.join(assets, "app-1.js"), "plain-js");
    await writeFile(path.join(assets, "app-1.js.br"), "brotli-js");
    await writeFile(path.join(assets, "app-1.js.gz"), "gzip-js");
  });
  afterAll(() => server.close());

  it.each([
    ["gzip, deflate, br", "br", "brotli-js"],
    ["gzip", "gzip", "gzip-js"],
    ["br;q=0, *", "gzip", "gzip-js"],
    ["br;q=0, gzip", "gzip", "gzip-js"],
    [undefined, undefined, "plain-js"],
  ])("Accept-Encoding %s gets %s", async (accept, encoding, body) => {
    const res = await raw(`${server.base}/assets/app-1.js`, accept);
    expect(res.body).toBe(body);
    expect(res.headers["content-encoding"]).toBe(encoding);
    expect(res.headers["content-length"]).toBe(String(Buffer.byteLength(body)));
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("a page without variants goes out as it is, never cached without asking", async () => {
    const res = await raw(`${server.base}/join/abc`, "gzip, br");
    expect(res.body).toBe("plain-html");
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-cache");
  });
});

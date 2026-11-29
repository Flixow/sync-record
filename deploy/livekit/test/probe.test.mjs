// node --test deploy/livekit/test/probe.test.mjs (run by npm run test:deploy)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { TokenVerifier } from "livekit-server-sdk";
import { accessToken, parseBindingResponse } from "../proof/probe.mjs";

const probePath = fileURLToPath(new URL("../proof/probe.mjs", import.meta.url));
const MAGIC = 0x2112a442;

function request() {
  const message = Buffer.alloc(20);
  message.writeUInt16BE(1, 0);
  message.writeUInt32BE(MAGIC, 4);
  for (let i = 8; i < 20; i += 1) message[i] = i;
  return message;
}

/** Binding success response for `request` mapping the client to ip:port (XOR-MAPPED-ADDRESS). */
function response(req, ip, port, { type = 0x0101 } = {}) {
  const attr = Buffer.alloc(12);
  attr.writeUInt16BE(0x0020, 0);
  attr.writeUInt16BE(8, 2);
  attr[5] = 0x01;
  attr.writeUInt16BE(port ^ (MAGIC >>> 16), 6);
  ip.split(".").forEach((octet, i) => {
    attr[8 + i] = Number(octet) ^ ((MAGIC >>> (24 - 8 * i)) & 0xff);
  });
  const header = Buffer.from(req.subarray(0, 20));
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(attr.length, 2);
  return Buffer.concat([header, attr]);
}

test("a STUN binding success is decoded to the mapped address", () => {
  const req = request();
  assert.equal(parseBindingResponse(req, response(req, "203.0.113.9", 54321)), "203.0.113.9:54321");
});

test("STUN answers that are not a success for this request are rejected", () => {
  const req = request();
  assert.throws(() => parseBindingResponse(req, response(req, "203.0.113.9", 1, { type: 0x0111 })), /error response/);
  const other = request();
  other[10] ^= 0xff;
  assert.throws(() => parseBindingResponse(req, response(other, "203.0.113.9", 1)), /does not match/);
  assert.throws(() => parseBindingResponse(req, Buffer.alloc(8)), /short STUN/);
  assert.throws(() => parseBindingResponse(req, response(req, "203.0.113.9", 1, { type: 0x0017 })), /not a STUN binding success/);
});

test("an access token is a valid LiveKit join token for exactly the requested room and identity", async () => {
  const token = accessToken("k-test", "s".repeat(40), "sr-room", "proof-a", 120);
  const verifier = new TokenVerifier("k-test", "s".repeat(40));
  const claims = await verifier.verify(token, 0);
  assert.equal(claims.sub, "proof-a");
  assert.equal(claims.video?.room, "sr-room");
  assert.equal(claims.video?.roomJoin, true);
  assert.equal(claims.video?.roomAdmin, undefined, "a proof token must not carry admin rights");
  await assert.rejects(new TokenVerifier("k-test", "x".repeat(40)).verify(token, 0));
});

function runProbe(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [probePath, ...args], { env: { ...process.env, LIVEKIT_API_KEY: "", LIVEKIT_API_SECRET: "" } }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, stdout: stdout.trim() });
    });
  });
}

test("stun-udp decodes the answer of a STUN responder", async () => {
  const server = dgram.createSocket("udp4");
  server.on("message", (message, remote) => server.send(response(message, "198.51.100.7", 4242), remote.port, remote.address));
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const ok = await runProbe("stun-udp", "127.0.0.1", String(port));
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /server saw us as 198\.51\.100\.7:4242/);
  server.close();
});

test("udp-open reports a closed port as refused", async () => {
  const holder = dgram.createSocket("udp4");
  holder.bind(0, "127.0.0.1");
  await once(holder, "listening");
  const { port } = holder.address();
  holder.close();
  const result = await runProbe("udp-open", "127.0.0.1", String(port));
  assert.equal(result.code, 1);
  assert.match(result.stdout, /refused/);
});

test("the token command refuses to run without a key pair", async () => {
  const result = await runProbe("token", "room", "identity");
  assert.equal(result.code, 1);
  assert.match(result.stdout, /not set/);
});

#!/usr/bin/env node
// Network probes for deploy/livekit/proof.sh. Node built-ins only (no dependency); never prints the API secret or a token.
//
//   probe.mjs tcp      HOST PORT
//   probe.mjs stun-udp HOST PORT                       STUN binding request over UDP (3478; 7882 as far as the ICE mux answers)
//   probe.mjs udp-open HOST PORT                       "refused" (ICMP port unreachable) fails; silence is inconclusive (a firewall drops silently, and
//                                                       the ICE mux on 7882 never answers a stranger's STUN, so only a real join proves 7882)
//   probe.mjs stun-tls HOST PORT SERVERNAME [CAFILE]   STUN binding request inside TLS (TURN/TLS on 443)
//   probe.mjs token    ROOM IDENTITY                   LiveKit access token on stdout; key pair from LIVEKIT_API_KEY / LIVEKIT_API_SECRET
//   probe.mjs ws-join  HOST CONNECT_IP PORT tls|plain ROOM IDENTITY [CAFILE]   signalling join: handshake, token check, join response
//
// Exit 0 = success; 1 = the probe ran and the answer was wrong; the reason is the single line on stdout.
import { createHmac, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import { readFileSync } from "node:fs";

const TIMEOUT_MS = 4000;
const MAGIC = 0x2112a442;

function bindingRequest() {
  const message = Buffer.alloc(20);
  message.writeUInt16BE(0x0001, 0);
  message.writeUInt16BE(0, 2);
  message.writeUInt32BE(MAGIC, 4);
  randomBytes(12).copy(message, 8);
  return message;
}

/** Parses a STUN binding success response for the given request; returns the mapped address or throws. */
export function parseBindingResponse(request, response) {
  if (response.length < 20) throw new Error(`short STUN answer (${response.length} bytes)`);
  const type = response.readUInt16BE(0);
  if (type === 0x0111) throw new Error("STUN error response (0x0111)");
  if (type !== 0x0101) throw new Error(`not a STUN binding success (type 0x${type.toString(16)})`);
  if (response.readUInt32BE(4) !== MAGIC || !response.subarray(8, 20).equals(request.subarray(8, 20))) throw new Error("STUN answer does not match the request");
  const end = Math.min(response.length, 20 + response.readUInt16BE(2));
  for (let offset = 20; offset + 4 <= end; ) {
    const attr = response.readUInt16BE(offset);
    const length = response.readUInt16BE(offset + 2);
    const value = response.subarray(offset + 4, offset + 4 + length);
    if ((attr === 0x0020 || attr === 0x0001) && value.length >= 8 && value[1] === 0x01) {
      const xor = attr === 0x0020;
      const port = value.readUInt16BE(2) ^ (xor ? MAGIC >>> 16 : 0);
      const ip = [4, 5, 6, 7].map((i, n) => value[i] ^ (xor ? (MAGIC >>> (24 - 8 * n)) & 0xff : 0)).join(".");
      return `${ip}:${port}`;
    }
    offset += 4 + length + ((4 - (length % 4)) % 4);
  }
  return "no mapped address";
}

function fail(reason) {
  console.log(reason);
  process.exit(1);
}

function stunUdp(host, port) {
  const request = bindingRequest();
  const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
  const timer = setTimeout(() => {
    socket.close();
    fail(`no STUN answer from ${host}:${port}/udp within ${TIMEOUT_MS} ms`);
  }, TIMEOUT_MS);
  socket.on("error", (error) => fail(`udp error: ${error.message}`));
  socket.on("message", (response) => {
    clearTimeout(timer);
    socket.close();
    try {
      console.log(`STUN binding ok, server saw us as ${parseBindingResponse(request, response)}`);
    } catch (error) {
      fail(error.message);
    }
  });
  socket.send(request, port, host, (error) => error && fail(`udp send failed: ${error.message}`));
}

function udpOpen(host, port) {
  const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
  let sent = 0;
  const fire = () => {
    sent += 1;
    socket.send(bindingRequest(), (error) => error && fail(`udp send failed: ${error.message}`));
  };
  socket.on("error", (error) => {
    socket.close();
    fail(error.code === "ECONNREFUSED" ? `refused: ${host}:${port}/udp answered ICMP port unreachable (nothing listens there)` : `udp error: ${error.message}`);
  });
  socket.on("message", () => {
    socket.close();
    console.log(`answered from ${host}:${port}/udp`);
  });
  socket.connect(port, host, () => {
    fire();
    const again = setInterval(fire, 500);
    setTimeout(() => {
      clearInterval(again);
      socket.close();
      console.log(`no ICMP refusal after ${sent} packets: open or silently filtered (inconclusive; the browser join proves it)`);
    }, 2500);
  });
}

function stunTls(host, port, servername, cafile) {
  const request = bindingRequest();
  const socket = tls.connect({ host, port, servername, ...(cafile ? { ca: readFileSync(cafile) } : {}), timeout: TIMEOUT_MS });
  const chunks = [];
  socket.on("secureConnect", () => socket.write(request));
  socket.on("data", (chunk) => {
    chunks.push(chunk);
    const all = Buffer.concat(chunks);
    if (all.length < 20 || all.length < 20 + all.readUInt16BE(2)) return;
    socket.destroy();
    try {
      console.log(`TLS ok (${socket.getProtocol()}, ALPN ${socket.alpnProtocol || "none"}), STUN binding ok, server saw us as ${parseBindingResponse(request, all)}`);
    } catch (error) {
      fail(error.message);
    }
  });
  socket.on("timeout", () => fail(`no answer from ${host}:${port} (servername ${servername}) within ${TIMEOUT_MS} ms`));
  socket.on("error", (error) => fail(`tls error: ${error.message}`));
  socket.on("close", () => chunks.length === 0 && fail("connection closed before any STUN answer (wrong SNI route, or TURN refused the PROXY header)"));
}

function tcp(host, port) {
  const socket = net.connect({ host, port, timeout: TIMEOUT_MS }, () => {
    socket.destroy();
    console.log(`TCP connect to ${host}:${port} ok`);
  });
  socket.on("timeout", () => fail(`TCP connect to ${host}:${port} timed out`));
  socket.on("error", (error) => fail(`TCP connect to ${host}:${port} failed: ${error.code ?? error.message}`));
}

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

/** HS256 LiveKit access token, same shape the collector mints (src/server/livekit.ts). */
export function accessToken(key, secret, room, identity, ttlSeconds = 120, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({ iss: key, sub: identity, jti: identity, name: identity, nbf: iat, exp: iat + ttlSeconds, video: { room, roomJoin: true, canPublish: true, canSubscribe: true } }),
  );
  const signature = createHmac("sha256", secret).update(`${header}.${claims}`).digest("base64url");
  return `${header}.${claims}.${signature}`;
}

function tokenFromEnv(room, identity) {
  const key = process.env.LIVEKIT_API_KEY;
  const secret = process.env.LIVEKIT_API_SECRET;
  if (!key || !secret) fail("LIVEKIT_API_KEY / LIVEKIT_API_SECRET are not set in the environment");
  return accessToken(key, secret, room, identity);
}

/** Minimal WebSocket client: handshake plus the first server frame. Lets the proof connect to an IP while presenting an SNI name. */
function wsJoin(host, connectIp, port, mode, room, identity, cafile) {
  const token = tokenFromEnv(room, identity);
  const path = `/rtc?access_token=${token}&auto_subscribe=1&sdk=js&version=2.25.0&protocol=16&adaptive_stream=1`;
  const key = randomBytes(16).toString("base64");
  const onConnect = (socket) =>
    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://${host}\r\n\r\n`);
  const socket =
    mode === "tls"
      ? tls.connect({ host: connectIp, port, servername: host, ALPNProtocols: ["http/1.1"], ...(cafile ? { ca: readFileSync(cafile) } : {}), timeout: TIMEOUT_MS }, () => onConnect(socket))
      : net.connect({ host: connectIp, port, timeout: TIMEOUT_MS }, () => onConnect(socket));
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  socket.on("timeout", () => fail(`signalling timed out (${host}:${port})`));
  socket.on("error", (error) => fail(`signalling connection failed: ${error.message}`));
  socket.on("close", () => !upgraded && fail("connection closed before the WebSocket upgrade"));
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const status = buffer.subarray(0, buffer.indexOf("\r\n")).toString("latin1");
      if (!status.includes(" 101 ")) fail(`upgrade refused: ${status} (401 = key pair does not match the server)`);
      upgraded = true;
      buffer = buffer.subarray(end + 4);
    }
    if (buffer.length < 2) return;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) return;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (buffer.length < offset + length) return;
    const payload = buffer.subarray(offset, offset + length).toString("latin1");
    socket.destroy();
    const urls = [...new Set(payload.match(/turns?:[A-Za-z0-9.:_?=&-]+/g) ?? [])];
    console.log(`signalling join ok (${length} bytes); advertised TURN: ${urls.length ? urls.join(" ") : "none"}`);
  });
}

const [command, ...args] = process.argv.slice(2);
const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  try {
    if (command === "tcp") tcp(args[0], Number(args[1]));
    else if (command === "stun-udp") stunUdp(args[0], Number(args[1]));
    else if (command === "udp-open") udpOpen(args[0], Number(args[1]));
    else if (command === "stun-tls") stunTls(args[0], Number(args[1]), args[2], args[3]);
    else if (command === "token") process.stdout.write(tokenFromEnv(args[0], args[1]));
    else if (command === "ws-join") wsJoin(args[0], args[1], Number(args[2]), args[3], args[4], args[5], args[6]);
    else fail("usage: probe.mjs tcp|stun-udp|udp-open|stun-tls|token|ws-join ...");
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

#!/usr/bin/env node
// Real media proof for deploy/livekit/proof.sh: two participants join one room from a headless Chrome page, one publishes a
// synthetic tone, the other must receive it, and the SELECTED ICE candidate pair says which network path carried it.
//
//   browser-join.mjs --url wss://rtc.example --mode udp|relay-tls [--udp-port 7882] [--chrome PATH]
//
//   udp        no restriction: the selected pair must be UDP (and end on the media port): proves 7882/udp
//   relay-tls  only TURN/TLS is offered and relayed candidates are forced: proves turns:<turn host>:443 (nginx stream split) -> TURN, as seen from
//              a network that blocks UDP. Implemented in the page by dropping every non-"turns:" URL and forcing iceTransportPolicy "relay".
//
// ICE/TCP (7881) is not offered as a mode: forcing a browser off UDP from inside a page is not reliable (the server's ICE agent
// still finds our UDP candidates peer-reflexively), so 7881 is proven by the connect probe in proof.sh plus a run from a network
// that really blocks UDP (relay-tls shows TURN/TLS works there; ICE/TCP is the fallback LiveKit tries before TURN).
// Key pair from LIVEKIT_API_KEY / LIVEKIT_API_SECRET (never printed). Browser: CDP_URL (an already running Chrome, for
// example one started with --remote-debugging-port) or --chrome / CHROME / google-chrome launched headless and closed afterwards.
// Needs `npm ci` in the repository (playwright-core, livekit-client). Prints one JSON result line and a verdict; exit 0 = pass.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { accessToken } from "./probe.mjs";

const require = createRequire(import.meta.url);

const options = { mode: "udp", url: "", udpPort: 7882, chrome: process.env.CHROME || "google-chrome", timeoutMs: 25000 };
for (let i = 2; i < process.argv.length; i += 2) {
  const flag = process.argv[i];
  const value = process.argv[i + 1];
  if (flag === "--url") options.url = value ?? "";
  else if (flag === "--mode") options.mode = value ?? "";
  else if (flag === "--udp-port") options.udpPort = Number(value);
  else if (flag === "--chrome") options.chrome = value ?? "";
  else if (flag === "--timeout-ms") options.timeoutMs = Number(value);
  else usage(`unknown option ${flag}`);
}
if (!options.url || !["udp", "relay-tls"].includes(options.mode)) usage("--url and --mode udp|relay-tls are required");

function usage(message) {
  console.log(`${message}\nusage: browser-join.mjs --url wss://HOST --mode udp|relay-tls [--udp-port 7882] [--chrome PATH] [--timeout-ms N]`);
  process.exit(2);
}
function finish(ok, message, result) {
  if (result) console.log(`RESULT ${JSON.stringify(result)}`);
  console.log(`${ok ? "PASS" : "FAIL"}: ${message}`);
  process.exit(ok ? 0 : 1);
}

const key = process.env.LIVEKIT_API_KEY;
const secret = process.env.LIVEKIT_API_SECRET;
if (!key || !secret) finish(false, "LIVEKIT_API_KEY / LIVEKIT_API_SECRET are not set in the environment");

let chromium;
let umdPath;
try {
  ({ chromium } = require("playwright-core"));
  umdPath = require.resolve("livekit-client"); // the "require" export condition is the UMD bundle
} catch {
  finish(false, "playwright-core / livekit-client not found: run `npm ci` in the repository first");
}

const room = `proof-${Date.now().toString(36)}`;
const tokens = { a: accessToken(key, secret, room, "proof-a"), b: accessToken(key, secret, room, "proof-b") };

const useCdp = Boolean(process.env.CDP_URL);
let browser;
try {
  browser = useCdp
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch({
        executablePath: options.chrome,
        headless: true,
        args: [],
      });
} catch (error) {
  finish(false, `could not start or reach Chrome: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
}

const server = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>livekit proof</title>"));
await new Promise((resolveListening) => server.listen(0, "127.0.0.1", resolveListening));
const context = await browser.newContext();
const page = await context.newPage();
let result;
try {
  await page.addInitScript((mode) => {
    // Remember every peer connection for getStats, and for relay-tls offer nothing but TURN/TLS, relayed only. LiveKit hands
    // the ICE servers over after construction (setConfiguration), so both entry points are filtered.
    const Original = window.RTCPeerConnection;
    const tlsOnly = (config) => ({
      ...config,
      iceServers: (config?.iceServers ?? [])
        .map((server) => ({ ...server, urls: [].concat(server.urls).filter((url) => url.startsWith("turns:")) }))
        .filter((server) => server.urls.length > 0),
      iceTransportPolicy: "relay",
    });
    window.__pcs = [];
    window.RTCPeerConnection = function (config, ...rest) {
      const pc = new Original(mode === "relay-tls" ? tlsOnly(config) : config, ...rest);
      window.__pcs.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = Original.prototype;
    Object.setPrototypeOf(window.RTCPeerConnection, Original);
    if (mode === "relay-tls") {
      const setConfiguration = Original.prototype.setConfiguration;
      Original.prototype.setConfiguration = function (config) {
        return setConfiguration.call(this, tlsOnly(config));
      };
    }
  }, options.mode);
  // A real loopback origin: Chrome's local-network-access check blocks a page whose address space is not loopback from
  // reaching a loopback LiveKit (the local tests); a public server is unaffected either way.
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.addScriptTag({ path: resolve(umdPath) });

  result = await page.evaluate(
    async ({ url, tokens, timeoutMs }) => {
      const { Room, RoomEvent, LocalAudioTrack, Track } = window.LivekitClient;
      const within = (promise, label) =>
        Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), timeoutMs))]);
      const audio = new AudioContext();
      const tone = audio.createOscillator();
      const sink = audio.createMediaStreamDestination();
      tone.frequency.value = 440;
      tone.connect(sink);
      tone.start();
      await audio.resume();
      const publisher = new Room();
      const listener = new Room();
      const subscribed = new Promise((resolveSubscribed) => listener.on(RoomEvent.TrackSubscribed, () => resolveSubscribed(true)));
      await within(listener.connect(url, tokens.b), "listener connect (signalling)");
      await within(publisher.connect(url, tokens.a), "publisher connect (signalling)");
      const track = new LocalAudioTrack(sink.stream.getAudioTracks()[0]);
      await within(publisher.localParticipant.publishTrack(track, { source: Track.Source.Microphone }), "publish");
      await within(subscribed, "listener subscribed to the tone");

      const sample = async () => {
        const pairs = [];
        let bytes = 0;
        for (const pc of window.__pcs) {
          const stats = await pc.getStats();
          const byId = new Map();
          stats.forEach((entry) => byId.set(entry.id, entry));
          stats.forEach((entry) => {
            if (entry.type === "inbound-rtp" && entry.kind === "audio") bytes += entry.bytesReceived ?? 0;
          });
          stats.forEach((entry) => {
            if (entry.type !== "transport" || !entry.selectedCandidatePairId) return;
            const pair = byId.get(entry.selectedCandidatePairId);
            const local = pair && byId.get(pair.localCandidateId);
            const remote = pair && byId.get(pair.remoteCandidateId);
            if (!local || !remote) return;
            pairs.push({
              local: { type: local.candidateType, protocol: local.protocol, relayProtocol: local.relayProtocol ?? null },
              remote: { type: remote.candidateType, protocol: remote.protocol, port: remote.port },
            });
          });
        }
        return { pairs, bytes };
      };
      const deadline = Date.now() + timeoutMs;
      let last = await sample();
      while ((last.bytes === 0 || last.pairs.length === 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        last = await sample();
      }
      await publisher.disconnect();
      await listener.disconnect();
      await audio.close();
      return last;
    },
    { url: options.url, tokens, timeoutMs: options.timeoutMs },
  );
} catch (error) {
  const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
  await closeAll();
  finish(false, `join did not complete: ${reason}`);
}
await closeAll();

async function closeAll() {
  server.close();
  await page.close().catch(() => undefined);
  await context.close().catch(() => undefined);
  if (!useCdp) await browser.close().catch(() => undefined);
}

const { pairs, bytes } = result;
const summary = { mode: options.mode, bytesReceived: bytes, selectedPairs: pairs };
if (bytes <= 0) finish(false, "joined and subscribed, but no audio bytes arrived", summary);
if (pairs.length === 0) finish(false, "no selected ICE candidate pair found", summary);
const describe = (p) => `${p.local.type}/${p.local.relayProtocol ?? p.local.protocol} -> ${p.remote.type}/${p.remote.protocol}:${p.remote.port}`;
if (options.mode === "relay-tls") {
  const bad = pairs.filter((p) => p.local.type !== "relay" || p.local.relayProtocol !== "tls");
  if (bad.length) finish(false, `expected relay over TLS only, saw ${bad.map(describe).join("; ")}`, summary);
  finish(true, `audio flowed through TURN/TLS on 443 (${pairs.map(describe).join("; ")})`, summary);
} else {
  const bad = pairs.filter((p) => p.local.protocol !== "udp" || p.local.type === "relay" || p.remote.port !== options.udpPort);
  if (bad.length) finish(false, `expected direct UDP to port ${options.udpPort}, saw ${bad.map(describe).join("; ")} (UDP blocked on this network? try --mode relay-tls)`, summary);
  finish(true, `audio flowed over UDP to ${options.udpPort} (${pairs.map(describe).join("; ")})`, summary);
}

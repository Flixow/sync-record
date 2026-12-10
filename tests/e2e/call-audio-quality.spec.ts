import { mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import path from "node:path";
import { type Browser, type Page, expect, test } from "@playwright/test";
import {
  RoomHarness,
  endSession,
  expectCallTiles,
  expectHearing,
  expectRecording,
  joinCall,
  keepMicCaptures,
  launchE2EBrowser,
  liveMicCaptures,
  participantByName,
  prepareRecorder,
  readManifest,
  removeE2EData,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// The sound of the call, measured (S-1218). Not a gate: it runs only with CALL_AUDIO_MEASURE=1, against a browser whose fake microphone
// is a speech file with noise in it, and writes what the other side receives, what the sender records and the WebRTC numbers of both
// to CALL_AUDIO_OUT. The analysis (noise floor in the pauses, SNR, DNSMOS) is scripts/call-audio-bench; see docs/call-audio.md.
//
//   deploy-or-own Chrome started with FAKE_MEDIA_ARGS and --use-file-for-fake-audio-capture=<speech+noise.wav>, then:
//   CALL_AUDIO_MEASURE=1 CALL_AUDIO_OUT=out/after-hp CALL_AUDIO_HEADPHONES=1 E2E_CDP_URL=http://127.0.0.1:9222 \
//     npx playwright test tests/e2e/call-audio-quality.spec.ts
//
// The sender ("Michal") speaks; the receiver ("Daniel") is a second profile of the same browser. CALL_AUDIO_HEADPHONES=1 ticks the
// sender's headphones toggle (the device-name guess ticks it by itself for AirPods, headsets and the like).

test.skip(process.env.CALL_AUDIO_MEASURE !== "1", "a measurement, run on demand");

const SECONDS = Number(process.env.CALL_AUDIO_SECONDS ?? 40);
const HEADPHONES = process.env.CALL_AUDIO_HEADPHONES === "1";

let browser: Browser;
let rooms: RoomHarness;

test.setTimeout(SECONDS * 1000 + 300_000);

test.beforeAll(async () => {
  browser = await launchE2EBrowser();
});

test.afterAll(async () => {
  await browser?.close();
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(browser);
});

test.afterEach(async () => {
  await rooms.finish();
});

/** Keeps every RTCPeerConnection the page makes, to read the WebRTC statistics of what is sent and received. */
function keepPeerConnections(): void {
  const kept: RTCPeerConnection[] = [];
  (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs = kept;
  const Original = window.RTCPeerConnection;
  const Wrapped = function (this: unknown, ...args: ConstructorParameters<typeof RTCPeerConnection>) {
    const pc = new Original(...args);
    kept.push(pc);
    return pc;
  } as unknown as typeof RTCPeerConnection;
  Wrapped.prototype = Original.prototype;
  Object.setPrototypeOf(Wrapped, Original);
  window.RTCPeerConnection = Wrapped;
}

interface AudioRtpNumbers {
  outbound: { bytesSent: number; packetsSent: number; codec: string | null; fmtp: string | null; channels: number | null; targetBitrate: number | null }[];
  inbound: { bytesReceived: number; packetsReceived: number; packetsLost: number; concealedSamples: number; totalSamplesReceived: number; jitter: number; codec: string | null; fmtp: string | null }[];
  senderTracks: Record<string, unknown>[];
}

function audioRtp(page: Page): Promise<AudioRtpNumbers> {
  return page.evaluate(async () => {
    const out: AudioRtpNumbers = { outbound: [], inbound: [], senderTracks: [] };
    for (const pc of (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? []) {
      if (pc.connectionState === "closed") continue;
      const report = await pc.getStats();
      const codecs = new Map<string, { mimeType?: string; sdpFmtpLine?: string; channels?: number }>();
      report.forEach((stat: { type: string; id: string }) => {
        if (stat.type === "codec") codecs.set(stat.id, stat as never);
      });
      report.forEach((raw: Record<string, unknown>) => {
        if (raw.kind !== "audio") return;
        const codec = codecs.get(String(raw.codecId));
        if (raw.type === "outbound-rtp") {
          out.outbound.push({
            bytesSent: Number(raw.bytesSent ?? 0),
            packetsSent: Number(raw.packetsSent ?? 0),
            codec: codec?.mimeType ?? null,
            fmtp: codec?.sdpFmtpLine ?? null,
            channels: codec?.channels ?? null,
            targetBitrate: typeof raw.targetBitrate === "number" ? raw.targetBitrate : null,
          });
        }
        if (raw.type === "inbound-rtp") {
          out.inbound.push({
            bytesReceived: Number(raw.bytesReceived ?? 0),
            packetsReceived: Number(raw.packetsReceived ?? 0),
            packetsLost: Number(raw.packetsLost ?? 0),
            concealedSamples: Number(raw.concealedSamples ?? 0),
            totalSamplesReceived: Number(raw.totalSamplesReceived ?? 0),
            jitter: Number(raw.jitter ?? 0),
            codec: codec?.mimeType ?? null,
            fmtp: codec?.sdpFmtpLine ?? null,
          });
        }
      });
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind === "audio") out.senderTracks.push({ label: sender.track.label, ...sender.track.getSettings(), params: sender.getParameters().encodings });
      }
    }
    return out;
  });
}

/**
 * Records `seconds` of what the page receives from the other participant (the stream of the call's own audio element) with a MediaRecorder
 * in lossless PCM (WebM), base64. A recorder runs off the main thread: a ScriptProcessor on a busy page dropped blocks of the stream.
 */
function captureRemote(page: Page, seconds: number): Promise<string> {
  return page.evaluate(async (duration) => {
    const element = [...document.querySelectorAll("audio")].find((candidate) => candidate.srcObject instanceof MediaStream);
    if (!element) throw new Error("no remote audio element");
    const stream = new MediaStream((element.srcObject as MediaStream).getAudioTracks());
    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=pcm") ? "audio/webm;codecs=pcm" : "audio/webm;codecs=opus";
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 510_000 });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const stopped = new Promise<void>((resolve) => recorder.addEventListener("stop", () => resolve()));
    recorder.start(1000);
    await new Promise((resolve) => setTimeout(resolve, duration * 1000));
    recorder.stop();
    await stopped;
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }, seconds);
}

test("what the other side hears of a noisy microphone, and what the sender records", async () => {
  const OUT = process.env.CALL_AUDIO_OUT ? path.resolve(process.env.CALL_AUDIO_OUT) : test.info().outputDir;
  mkdirSync(OUT, { recursive: true });
  const hostSeat = await rooms.createSession("Michal", "en", { init: [keepMicCaptures, keepPeerConnections] });
  const { sessionId, page: sender } = hostSeat;
  const { page: receiver } = await rooms.joinAsGuest(hostSeat.invite, "Daniel", "en", { init: [keepPeerConnections] });
  await prepareRecorder(sender, HEADPHONES);
  await prepareRecorder(receiver, true);
  await joinCall(sender);
  await joinCall(receiver);
  await expectCallTiles([sender, receiver], 2);
  await expectHearing(receiver, "the receiver hears the sender");

  await startTake(sender);
  await expectRecording([sender, receiver]);
  await sender.waitForTimeout(3000); // the processing settles (auto gain, noise estimate)
  const before = { sender: await audioRtp(sender), receiver: await audioRtp(receiver), at: Date.now() };
  const captured = await captureRemote(receiver, SECONDS);
  const after = { sender: await audioRtp(sender), receiver: await audioRtp(receiver), at: Date.now() };
  const captures = await liveMicCaptures(sender);
  await stopTake(sender);
  await endSession(sender, [receiver]);

  writeFileSync(path.join(OUT, "received.webm"), Buffer.from(captured, "base64"));
  const manifest = await readManifest(sessionId);
  const michal = participantByName(manifest, "Michal");
  const audio = michal.tracks.find((track) => track.kind === "audio");
  expect(audio, "the sender's recorded microphone").toBeTruthy();
  if (audio) copyFileSync(trackFile(sessionId, michal, audio), path.join(OUT, "recorded.webm"));
  const seconds = (after.at - before.at) / 1000;
  const sentBytes = (numbers: AudioRtpNumbers) => numbers.outbound.reduce((sum, item) => sum + item.bytesSent, 0);
  const stats = {
    headphones: HEADPHONES,
    seconds,
    sentKbps: ((sentBytes(after.sender) - sentBytes(before.sender)) * 8) / seconds / 1000,
    senderOutbound: after.sender.outbound,
    senderTracks: after.sender.senderTracks,
    receiverInbound: after.receiver.inbound,
    micCaptures: captures,
    recordedSettings: audio?.settings ?? null,
    browser: browser.version(),
  };
  writeFileSync(path.join(OUT, "stats.json"), JSON.stringify(stats, null, 2) + "\n");
  console.log("CALL_AUDIO " + JSON.stringify(stats));
  expect(rooms.uncaughtErrors).toEqual([]);
});

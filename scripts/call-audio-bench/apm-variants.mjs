/* global AudioContext, AudioWorkletNode, Blob, Buffer, MediaRecorder, MediaStream, URL, btoa, console, fetch, navigator, process, setTimeout */
// apm-variants.mjs OUT_DIR [SECONDS] [variant,variant...]: what Chrome's own microphone processing does to the fake microphone, per
// setting, without a call (README.md in this directory). Each variant opens the microphone with its constraints (optionally through
// the app's gain stage with its limiter) and records SECONDS (35) locally in lossless PCM. Needs CDP_URL: a Chrome started with the
// fake-media flags and --use-file-for-fake-audio-capture=WORK/input/noisy.wav. The page is served by route interception on
// http://localhost (a secure context), so no server runs. Output: OUT_DIR/<variant>.webm and OUT_DIR/settings.json.
// Run it from the repository root, so that @playwright/test resolves.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium } from "@playwright/test";

// The suppressor's files, as the app serves them (src/web/lib/call-denoiser.ts).
const require = createRequire(import.meta.url);
const suppressorDir = path.dirname(require.resolve("@sapphi-red/web-noise-suppressor/rnnoise.wasm"));
const suppressorFiles = {
  "rnnoise-worklet.js": { type: "text/javascript", body: readFileSync(path.join(suppressorDir, "rnnoise", "workletProcessor.js")) },
  "rnnoise.wasm": { type: "application/wasm", body: readFileSync(path.join(suppressorDir, "rnnoise_simd.wasm")) },
};

const out = process.argv[2];
const seconds = Number(process.argv[3] ?? 35);
mkdirSync(out, { recursive: true });
const variants = {
  raw: { c: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } },
  "ec-ns-agc": { c: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } },
  "ec-ns-agc-limiter": { c: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, limiter: true },
  "ec-agc": { c: { echoCancellation: true, noiseSuppression: false, autoGainControl: true } },
  "ec-agc-limiter": { c: { echoCancellation: true, noiseSuppression: false, autoGainControl: true }, limiter: true },
  "ec-ns": { c: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } },
  ec: { c: { echoCancellation: true, noiseSuppression: false, autoGainControl: false } },
  // the call's sound stage as shipped: RNNoise (the app's WebAssembly build) -> gain -> limiter, on a capture without browser NS
  "ec-agc-rnnoise": { c: { echoCancellation: true, noiseSuppression: false, autoGainControl: true }, limiter: true, rnnoise: true },
  "ec-ns-agc-rnnoise": { c: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, limiter: true, rnnoise: true },
  "raw-rnnoise": { c: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, limiter: true, rnnoise: true },
};
const only = process.argv[4] ? process.argv[4].split(",") : Object.keys(variants);

const browser = await chromium.connectOverCDP(process.env.CDP_URL);
const context = await browser.newContext();
const page = await context.newPage();
await page.route("http://localhost:9/**", (route) => {
  const file = suppressorFiles[path.basename(new URL(route.request().url()).pathname)];
  if (file) return route.fulfill({ contentType: file.type, body: file.body });
  return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>apm</title>" });
});
await page.goto("http://localhost:9/apm.html");
const settings = {};
for (const name of only) {
  const variant = variants[name];
  const result = await page.evaluate(
    async ({ variant, seconds }) => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...variant.c, channelCount: 1 } });
      let track = stream.getAudioTracks()[0];
      let ctx = null;
      if (variant.limiter) {
        // the app's sound stage at 100 % (src/web/lib/call-audio-graph.ts)
        ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
        await ctx.resume();
        const src = ctx.createMediaStreamSource(stream);
        const gain = ctx.createGain();
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -3;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.002;
        limiter.release.value = 0.1;
        const dest = ctx.createMediaStreamDestination();
        dest.channelCount = 1;
        dest.channelCountMode = "explicit";
        let head = src;
        if (variant.rnnoise) {
          // a worklet's own fetch bypasses the route interception: load it through fetch, which does not
          const source = await (await fetch("/rnnoise-worklet.js")).text();
          await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
          const wasmBinary = await (await fetch("/rnnoise.wasm")).arrayBuffer();
          const node = new AudioWorkletNode(ctx, "@sapphi-red/web-noise-suppressor/rnnoise", { processorOptions: { maxChannels: 1, wasmBinary } });
          head = head.connect(node);
        }
        head.connect(gain).connect(limiter).connect(dest);
        track = dest.stream.getAudioTracks()[0];
      }
      const recorder = new MediaRecorder(new MediaStream([track]), { mimeType: "audio/webm;codecs=pcm" });
      const chunks = [];
      recorder.ondataavailable = (e) => chunks.push(e.data);
      const stopped = new Promise((r) => recorder.addEventListener("stop", r));
      recorder.start(1000);
      await new Promise((r) => setTimeout(r, seconds * 1000));
      recorder.stop();
      await stopped;
      const settings = stream.getAudioTracks()[0].getSettings();
      stream.getTracks().forEach((t) => t.stop());
      if (ctx) await ctx.close();
      const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { b64: btoa(bin), settings };
    },
    { variant, seconds },
  );
  writeFileSync(path.join(out, `${name}.webm`), Buffer.from(result.b64, "base64"));
  settings[name] = result.settings;
  console.log(name, JSON.stringify(result.settings));
}
writeFileSync(path.join(out, "settings.json"), JSON.stringify(settings, null, 2));
await context.close();
await browser.close();

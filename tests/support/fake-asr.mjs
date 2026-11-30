import { statSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";

/**
 * Two words by default. Asked for Polish (`lang: "pl"`) it answers with a long talk, so that a spec can scroll the transcript:
 * bursts of ten words, a pause of three seconds between them, for as long as the chunk (a 16 kHz mono 16-bit wav) lasts.
 */
function talk(file) {
  const words = [];
  const WORD_SEC = 0.35;
  const BURST = 10;
  const PAUSE_SEC = 3;
  const END_SEC = (statSync(file).size - 44) / 32_000 - 0.3;
  for (let at = 0.2, n = 0; at + WORD_SEC < END_SEC; n++) {
    words.push({ w: `slowo${n}`, s: at, e: at + WORD_SEC - 0.05 });
    at += WORD_SEC;
    if ((n + 1) % BURST === 0) at += PAUSE_SEC;
  }
  return words;
}

const answer = (request) =>
  (request.files ?? []).map((file) => {
    if (request.op === "detect") return { lang: "en", prob: 1, sec: 1 };
    return {
      lang: request.lang ?? "en",
      words:
        request.lang === "pl"
          ? talk(file)
          : [
              { w: "Hello,", s: 0.2, e: 0.5 },
              { w: "world.", s: 0.6, e: 1.0 },
            ],
    };
  });

// the worker protocol of src/server/post/asr.ts: one JSON request per line in, one JSON reply per line out
process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  process.stdout.write(`${JSON.stringify({ id: request.id, files: answer(request) })}\n`);
});

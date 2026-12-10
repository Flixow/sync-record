import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  RoomHarness,
  endSession,
  expectCallTiles,
  expectHearing,
  expectRecordedTracks,
  expectRecording,
  joinCall,
  keepMicCaptures,
  QUIET_VOICE_PEAK_DB,
  launchNormalLevelBrowser,
  launchQuietVoiceBrowser,
  liveMicCaptures,
  maxVolumeDb,
  participantByName,
  openSoundMenu,
  prepareRecorder,
  removeE2EData,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// The sound settings of the conversation (S-0866, AU2 and AU3; S-1218): a quiet microphone reaches the others lifted by the call's auto
// gain, headphones or not, its owner can still change what is sent, each voice can be made louder on the listening side, and none of that
// touches the recording.

/** Measures what the page's Web Audio sends to the speakers: every node that connects to a destination is tapped. Runs before the app. */
function tapSpeakers(): void {
  const taps: AnalyserNode[] = [];
  const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]): unknown {
    const target = args[0];
    if (target instanceof AudioDestinationNode) {
      const analyser = this.context.createAnalyser();
      analyser.fftSize = 2048;
      connect.call(this, analyser);
      taps.push(analyser);
    }
    return connect.apply(this, args);
  } as typeof AudioNode.prototype.connect;
  (window as unknown as { __speakerPeakDb: (ms: number) => Promise<number> }).__speakerPeakDb = async (ms) => {
    const data = new Float32Array(2048);
    let peak = 0;
    const end = performance.now() + ms;
    while (performance.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      for (const tap of taps) {
        tap.getFloatTimeDomainData(data);
        for (const value of data) peak = Math.max(peak, Math.abs(value));
      }
    }
    return peak > 0 ? 20 * Math.log10(peak) : -200;
  };
}

const speakerPeakDb = (page: Page, ms = 2500): Promise<number> => page.evaluate((duration) => (window as unknown as { __speakerPeakDb: (ms: number) => Promise<number> }).__speakerPeakDb(duration), ms);

let normalBrowser: Browser;
let quietBrowser: Browser;
let rooms: RoomHarness;
let mediaDir: string;

test.setTimeout(360_000);

test.beforeAll(async () => {
  mediaDir = await mkdtemp(path.join(tmpdir(), "e2e-sound-"));
  normalBrowser = await launchNormalLevelBrowser(mediaDir);
  quietBrowser = await launchQuietVoiceBrowser(mediaDir);
});

test.afterAll(async () => {
  await normalBrowser?.close();
  await quietBrowser?.close();
  await rm(mediaDir, { recursive: true, force: true });
  await removeE2EData();
});

test.beforeEach(() => {
  rooms = new RoomHarness(normalBrowser);
});

test.afterEach(async () => {
  await rooms.finish();
});

/** One pass of the looped sentence that is the quiet voice (tests/smoke/polish.flac, 8.5 s): a peak over it does not depend on where the sentence is. */
const SENTENCE_MS = 9000;

test("a quiet microphone reaches the others lifted, its owner can turn it down or up, a voice is louder by the listener's slider, and the recording stays as it was", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { browser: normalBrowser, init: [tapSpeakers] });
  const { sessionId, page: host } = hostSeat;
  const { page: quiet } = await rooms.joinAsGuest(hostSeat.invite, "Cichy", "en", { browser: quietBrowser, init: [keepMicCaptures] });
  await prepareRecorder(host, true);
  await prepareRecorder(quiet, true); // headphones: until S-1218 this route sent the raw recorded microphone, unlifted
  await joinCall(host);
  await joinCall(quiet);
  await expectCallTiles([host, quiet], 2);
  await expectHearing(host, "the host hears Cichy");

  // ---- the controls are there, and work in this browser: the noise suppressor loaded from the built bundle, under the real CSP ----
  await openSoundMenu(quiet);
  await expect(quiet.getByTestId("call-denoise")).toBeChecked();
  await expect(quiet.getByTestId("call-denoise")).toBeEnabled();
  await expect(quiet.getByTestId("call-denoise-unavailable")).toBeHidden();
  const micGain = quiet.getByTestId("call-mic-gain");
  await expect(micGain).toBeEnabled();
  await expect(quiet.getByTestId("call-mic-gain-unavailable")).toBeHidden();
  await expect(micGain).toHaveValue("100");
  expect(
    (await liveMicCaptures(quiet)).map((capture) => [capture.echoCancellation, capture.noiseSuppression]).sort(),
    "with headphones too, the call has its own processed capture (RNNoise runs after it); the recorded one is raw",
  ).toEqual([
    [false, false],
    [true, true],
  ]);

  // ---- Cichy's voice peaks at -52 dBFS on the microphone; the others hear it lifted by the call's auto gain ----
  await expect
    .poll(() => speakerPeakDb(host, SENTENCE_MS), { message: "the call's auto gain lifts the quiet voice", timeout: 90_000 })
    .toBeGreaterThan(QUIET_VOICE_PEAK_DB + 15);
  const before = await speakerPeakDb(host, SENTENCE_MS);

  // ---- the host makes Cichy louder on the host's side only (+9.5 dB at most) ----
  await openSoundMenu(host);
  const voice = host.locator('[data-testid^="call-volume-p"]');
  await expect(voice).toHaveCount(1);
  await voice.fill("300");
  await expect.poll(() => speakerPeakDb(host, SENTENCE_MS), { message: "300 % of Cichy is about 9.5 dB louder", timeout: 60_000 }).toBeGreaterThan(before + 6);
  await voice.fill("100");
  await expect.poll(() => speakerPeakDb(host, SENTENCE_MS), { message: "back to 100 %", timeout: 60_000 }).toBeLessThan(before + 3);

  // ---- Cichy turns the microphone down (-12 dB) and up (+20 dB): every listener hears it, the limiter keeps it under full scale ----
  await micGain.fill("25");
  await expect.poll(() => speakerPeakDb(host, SENTENCE_MS), { message: "Cichy at -12 dB", timeout: 60_000 }).toBeLessThan(before - 8);
  await micGain.fill("1000");
  await expect.poll(() => speakerPeakDb(host, SENTENCE_MS), { message: "Cichy at +20 dB", timeout: 60_000 }).toBeGreaterThan(before);
  expect(await speakerPeakDb(host, SENTENCE_MS)).toBeLessThan(0);

  // ---- a take: the recorded file is the raw microphone, quiet as it was, whatever the call sent ----
  await startTake(host);
  await expectRecording([host, quiet]);
  await quiet.waitForTimeout(6000);
  await stopTake(host);
  await endSession(host, [quiet]);
  const manifest = await expectRecordedTracks(sessionId, {
    tracks: { Hanna: ["audio", "camera"], Cichy: ["audio", "camera"] },
    minDurationSec: 3,
    // Cichy's voice peaks at QUIET_VOICE_PEAK_DB on purpose, under the shared -50 dBFS "not silent" floor (as in call-audio.spec.ts)
    audibleAboveDb: { Cichy: QUIET_VOICE_PEAK_DB - 12 },
  });
  const cichy = participantByName(manifest, "Cichy");
  const audio = cichy.tracks.find((track) => track.kind === "audio");
  if (!audio) throw new Error("Cichy has no audio track");
  expect(maxVolumeDb(trackFile(sessionId, cichy, audio)), "the auto gain and the gain stage never reach the recording").toBeLessThan(QUIET_VOICE_PEAK_DB + 6);
  expect(rooms.uncaughtErrors).toEqual([]);
});

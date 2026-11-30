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
  launchNormalLevelBrowser,
  launchQuietBrowser,
  maxVolumeDb,
  participantByName,
  openSoundMenu,
  prepareRecorder,
  removeE2EData,
  startTake,
  stopTake,
  trackFile,
} from "../support/room-e2e.js";

// The sound settings of the conversation (S-0866, AU2 and AU3): a quiet microphone can be lifted for the others, each voice can be
// made louder on the listening side, and none of that touches the recording.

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
  quietBrowser = await launchQuietBrowser(mediaDir);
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

test("a quiet microphone is lifted for the others by its owner, a voice is louder by the listener's slider, and the recording stays as it was", async () => {
  const hostSeat = await rooms.createSession("Hanna", "en", { browser: normalBrowser, init: [tapSpeakers] });
  const { sessionId, page: host } = hostSeat;
  const { page: quiet } = await rooms.joinAsGuest(hostSeat.invite, "Cichy", "en", { browser: quietBrowser });
  await prepareRecorder(host, "confirm");
  await prepareRecorder(quiet, "confirm"); // headphones: the call sends the raw recorded microphone, the route of a quiet guest
  await joinCall(host);
  await joinCall(quiet);
  await expectCallTiles([host, quiet], 2);
  await expectHearing(host, "the host hears Cichy");

  // ---- the controls are there, and the microphone one works in this browser ----
  await openSoundMenu(quiet);
  const micGain = quiet.getByTestId("call-mic-gain");
  await expect(micGain).toBeEnabled();
  await expect(quiet.getByTestId("call-mic-gain-unavailable")).toBeHidden();
  await expect(micGain).toHaveValue("100");

  // ---- Cichy's microphone peaks at -40 dBFS: that is what the host hears ----
  const before = await speakerPeakDb(host);
  expect(before, "Cichy is quiet at the host, as in the real session").toBeLessThan(-34);
  expect(before).toBeGreaterThan(-47);

  // ---- the host makes Cichy louder on the host's side only (+9.5 dB at most) ----
  await openSoundMenu(host);
  const voice = host.locator('[data-testid^="call-volume-p"]');
  await expect(voice).toHaveCount(1);
  await voice.fill("300");
  await expect.poll(() => speakerPeakDb(host), { message: "300 % of Cichy is about 9.5 dB louder" }).toBeGreaterThan(before + 6);
  await voice.fill("100");
  await expect.poll(() => speakerPeakDb(host), { message: "back to 100 %" }).toBeLessThan(before + 3);

  // ---- Cichy lifts the microphone by 20 dB: every listener hears it, the limiter keeps it under full scale ----
  await micGain.fill("1000");
  await expect.poll(() => speakerPeakDb(host), { message: "Cichy at +20 dB", timeout: 30_000 }).toBeGreaterThan(before + 14);
  expect(await speakerPeakDb(host)).toBeLessThan(0);

  // ---- a take: the recorded file is the raw microphone, quiet as it was, and the host hears the lifted one ----
  await startTake(host);
  await expectRecording([host, quiet]);
  await quiet.waitForTimeout(6000);
  await stopTake(host);
  await endSession(host, [quiet]);
  const manifest = await expectRecordedTracks(sessionId, { tracks: { Hanna: ["audio", "camera"], Cichy: ["audio", "camera"] }, minDurationSec: 3 });
  const cichy = participantByName(manifest, "Cichy");
  const audio = cichy.tracks.find((track) => track.kind === "audio");
  if (!audio) throw new Error("Cichy has no audio track");
  expect(maxVolumeDb(trackFile(sessionId, cichy, audio)), "the gain stage never reaches the recording").toBeLessThan(-32);
  expect(rooms.uncaughtErrors).toEqual([]);
});

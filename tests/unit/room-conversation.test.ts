import { afterEach, describe, expect, it, vi } from "vitest";
import type { PeakDetail } from "../../src/web/lib/level-monitor.js";
import type { Harness } from "./room-harness.js";
import { createHarness, idleTake, recordingTake, settle, until } from "./room-harness.js";

let h: Harness | null = null;
afterEach(() => {
  h?.room.dispose();
  h = null; // the browser stubs stay: uploads and timers of this room may still be winding down
});

async function joinedRoom(options: Parameters<typeof createHarness>[0] = {}, headphones: "yes" | "no" = "yes"): Promise<Harness> {
  h = createHarness({ callEnabled: true, ...options });
  await h.room.init();
  h.room.setHeadphones(headphones);
  await h.room.joinConversation();
  return h;
}

const published = (harness: Harness, source: string) => harness.livekit.publications.filter((item) => item.source === source);
const screenRecorders = (harness: Harness) => harness.recorders.filter((recorder) => recorder.kind === "screen");

describe("a collector without a conversation", () => {
  it("tells the page there is no call, so it can say so instead of leaving an unexplained empty room", async () => {
    h = createHarness({ callEnabled: false });
    await h.room.init();
    expect(h.room.callAvailable).toBe(false);
    expect(h.room.call).toBeNull();
    h.room.dispose();
    h = createHarness({ callEnabled: true });
    await h.room.init();
    expect(h.room.callAvailable).toBe(true);
    expect(h.room.call).not.toBeNull();
  });
});

describe("joining the conversation without the recording setup", () => {
  it("asks for the microphone itself and joins before the headphones are answered", async () => {
    h = createHarness({ callEnabled: true });
    // no permission yet: the browser's permission query says "prompt"
    vi.stubGlobal("navigator", { ...navigator, permissions: { query: async () => ({ state: "prompt" }) } });
    await h.room.init();
    expect(h.room.permission).toBe("unknown");
    await h.room.joinConversation();
    expect(h.room.permission).toBe("granted");
    expect(h.room.call?.connected).toBe(true);
    expect(published(h, "microphone")).toHaveLength(1);
    expect(h.room.headphones).toBe("unset"); // optional: nothing is asked for before the call
    expect(h.room.missingToStart).toEqual([]); // the microphone is all a recording needs
  });

  it("does not join when the microphone is refused", async () => {
    h = createHarness({ callEnabled: true });
    await h.room.init();
    h.setEnv({
      openMic: async () => {
        throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
      },
    });
    h.room.permission = "unknown";
    await h.room.joinConversation();
    expect(h.room.permission).toBe("denied");
    expect(h.room.call?.state).toBe("off");
  });
});

describe("what the call sends for the microphone (echo policy)", () => {
  it("with headphones: the same separate processed capture, unmuted; the raw recorded track is not sent (S-1218)", async () => {
    const harness = await joinedRoom({}, "yes");
    await until(() => published(harness, "microphone").length === 1, "mic published");
    expect(harness.opened.processedMic).toBe(1);
    const processed = harness.processedMics[0]?.getAudioTracks()[0];
    expect(processed?.clones).toContain(published(harness, "microphone")[0]?.track);
    const [raw] = harness.mics.map((stream) => stream.getAudioTracks()[0]);
    expect(raw?.clones).not.toContain(published(harness, "microphone")[0]?.track);
    expect(harness.room.call?.micMuted).toBe(false);
  });

  it("without headphones: a separate processed capture of the device, unmuted; the recorded mic stays raw", async () => {
    const harness = await joinedRoom({}, "no");
    await until(() => published(harness, "microphone").length === 1, "mic published");
    expect(harness.opened.processedMic).toBe(1);
    const processed = harness.processedMics[0]?.getAudioTracks()[0];
    expect(processed?.clones).toContain(published(harness, "microphone")[0]?.track);
    expect(harness.room.call?.micMuted).toBe(false);
    // a take records the raw track, not the processed one
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    expect(harness.recorders[0]?.stream.getAudioTracks()[0]?.getSettings().echoCancellation).toBe(false);
    // the call kept its capture across the take boundary (no re-publish)
    expect(published(harness, "microphone")).toHaveLength(1);
  });

  it("confirming headphones later keeps the processed capture: nothing is re-published", async () => {
    const harness = await joinedRoom({}, "no");
    await until(() => published(harness, "microphone").length === 1);
    const sent = published(harness, "microphone")[0]?.track;
    harness.room.setHeadphones("yes");
    await settle(2);
    expect(published(harness, "microphone").map((item) => item.track)).toEqual([sent]);
    expect(harness.processedMics[0]?.getAudioTracks()[0]?.readyState).toBe("live");
    expect(harness.opened.processedMic).toBe(1);
  });

  it("when the recorded track turned out processed too: drops the extra capture, joins muted, tells the participant", async () => {
    const harness = await joinedRoom({ rawMicProcessed: true }, "no");
    await until(() => harness.room.notices.some((notice) => notice.text.includes("headphones")), "notice");
    expect(harness.processedMics[0]?.getAudioTracks()[0]?.readyState).toBe("ended");
    await until(() => harness.room.call?.micMuted === true, "muted");
    const [raw] = harness.mics.map((stream) => stream.getAudioTracks()[0]);
    await until(() => published(harness, "microphone").length === 1 && raw?.clones.includes(published(harness, "microphone")[0]?.track as never) === true, "raw clone, muted");
    expect(published(harness, "microphone")[0]?.muted).toBe(true);
  });

  it("shared processing with headphones sends the raw clone unmuted; unticking headphones later mutes it and says why", async () => {
    const harness = await joinedRoom({ rawMicProcessed: true }, "yes");
    const [raw] = harness.mics.map((stream) => stream.getAudioTracks()[0]);
    await until(() => raw?.clones.includes(published(harness, "microphone")[0]?.track as never) === true, "raw clone published");
    expect(harness.room.call?.micMuted).toBe(false);
    expect(harness.room.notices.some((notice) => notice.text.includes("headphones"))).toBe(false);
    harness.room.setHeadphones("no");
    await until(() => harness.room.call?.micMuted === true, "muted once headphones are off");
    expect(harness.room.notices.filter((notice) => notice.text.includes("headphones"))).toHaveLength(1);
  });

  it("a processed capture that cannot be opened is not retried in that call: one notice, muted once, unmuting sticks; a new call tries again", async () => {
    const harness = createHarness({ callEnabled: true });
    h = harness;
    harness.processedMicScript.push(Object.assign(new Error("busy"), { name: "NotReadableError" }));
    await harness.room.init();
    harness.room.setHeadphones("no");
    await harness.room.joinConversation();
    await until(() => harness.room.call?.micMuted === true, "muted");
    const [raw] = harness.mics.map((stream) => stream.getAudioTracks()[0]);
    await until(() => raw?.clones.includes(published(harness, "microphone")[0]?.track as never) === true, "raw clone published");
    await harness.room.call?.toggleMic();
    await settle();
    expect(harness.room.call?.micMuted).toBe(false);
    expect(harness.opened.processedMic).toBe(1);
    expect(harness.room.notices.filter((notice) => notice.text.includes("headphones"))).toHaveLength(1);
    await harness.room.call?.leave();
    await harness.room.joinConversation();
    await until(() => harness.opened.processedMic === 2, "the processed capture tried again");
    const processed = harness.processedMics[0]?.getAudioTracks()[0];
    await until(() => processed?.clones.includes(published(harness, "microphone").at(-1)?.track as never) === true, "processed capture published");
  });

  it("a device that is not recorded uses its own processed capture", async () => {
    const harness = await joinedRoom({ recordingMissing: ["OPFS"] }, "yes");
    expect(harness.opened.mic).toBe(0);
    expect(published(harness, "microphone")).toHaveLength(1);
  });
});

describe("host mute", () => {
  it("is reflected in the call state of the muted participant, and does not touch the recording", async () => {
    const harness = await joinedRoom();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    harness.livekit.hostMuteMic();
    expect(harness.room.call?.micMuted).toBe(true);
    expect(harness.room.call?.micMutedByHost).toBe(true);
    expect(harness.recorders.every((recorder) => recorder.active)).toBe(true);
    expect(harness.recorders[0]?.stream.getAudioTracks()[0]?.readyState).toBe("live");
    await harness.room.call?.toggleMic(); // the participant can unmute themselves
    expect(harness.room.call?.micMuted).toBe(false);
    expect(harness.room.call?.micMutedByHost).toBe(false);
  });
});

describe("the \"joined muted\" banner", () => {
  it("is not shown to somebody who muted themselves: that was their own choice", async () => {
    const harness = await joinedRoom({}, "no"); // no headphones confirmed, so the call has its own processed capture and joins unmuted
    expect(harness.room.call?.micMuted).toBe(false);
    await harness.room.call?.toggleMic();
    expect(harness.room.call?.micMuted).toBe(true);
    expect(harness.room.call?.micJoinedMuted).toBe(false);
  });

  it("is shown when the echo policy joined them muted, and goes away with the first unmute", async () => {
    const harness = await joinedRoom({ rawMicProcessed: true }, "no");
    await until(() => harness.room.call?.micMuted === true, "muted by the policy");
    await harness.room.call?.leave();
    await harness.room.joinConversation(); // the processed recording is known now: the call joins muted
    expect(harness.room.call?.micMuted).toBe(true);
    expect(harness.room.call?.micJoinedMuted).toBe(true);
    await harness.room.call?.toggleMic();
    expect(harness.room.call?.micMuted).toBe(false);
    expect(harness.room.call?.micJoinedMuted).toBe(false);
    await harness.room.call?.toggleMic(); // muting again is their own doing
    expect(harness.room.call?.micJoinedMuted).toBe(false);
  });
});

describe("muting somebody as the host", () => {
  it("tells the host why nothing happened instead of staying silent", async () => {
    const harness = await joinedRoom();
    harness.events.emit({ type: "roster", roster: [{ participantId: "p2-bartek", name: "Bartek", host: false, online: true, status: "active", state: "ready", kinds: [] }] });
    harness.collector.muteAnswer = { muted: [], skipped: "not_in_call" };
    await harness.room.muteParticipant("p2-bartek");
    expect(harness.room.notices.at(-1)?.text).toBe("Bartek is not in the conversation.");
    harness.collector.muteAnswer = { muted: [], skipped: "mic_off" };
    await harness.room.muteParticipant("p2-bartek");
    expect(harness.room.notices.at(-1)?.text).toBe("Bartek's microphone is already off.");
  });

  it("says nothing when the microphone was muted, and says so when Mute everyone found nobody", async () => {
    const harness = await joinedRoom();
    harness.collector.muteAnswer = { muted: ["p2-bartek"] };
    await harness.room.muteParticipant("p2-bartek");
    await harness.room.muteAll();
    expect(harness.room.notices).toEqual([]);
    harness.collector.muteAnswer = { muted: [] };
    await harness.room.muteAll();
    expect(harness.room.notices.at(-1)?.text).toBe("Nobody had a live microphone to mute.");
  });
});

describe("screen share across take boundaries", () => {
  it("is one capture: the call publishes a clone, each take records another clone, the share outlives the take", async () => {
    const harness = await joinedRoom();
    expect(harness.room.screenControls).toEqual({ share: true, stop: false });
    await harness.room.shareScreen();
    await until(() => published(harness, "screen_share").length === 1, "screen published");
    expect(harness.opened.screen).toBe(1);
    const shareTrack = harness.screens[0]?.getVideoTracks()[0];
    expect(harness.room.screenControls).toEqual({ share: false, stop: true });
    expect(published(harness, "screen_share")).toHaveLength(1);
    expect(shareTrack?.clones).toContain(published(harness, "screen_share")[0]?.track);
    expect(screenRecorders(harness)).toHaveLength(0); // no take: shared, not recorded

    // take 1 starts while sharing: the screen is recorded from the same share, with no second picker
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording" && screenRecorders(harness).length === 1, "screen recorder");
    expect(harness.opened.screen).toBe(1);
    const recorded = screenRecorders(harness)[0]?.stream.getVideoTracks()[0];
    expect(shareTrack?.clones).toContain(recorded);
    expect(recorded).not.toBe(published(harness, "screen_share")[0]?.track);

    // the take stops: the segment ends, the share and the call's screen go on
    harness.events.emit({ type: "take", take: idleTake(1) });
    await until(() => harness.room.phase === "setup");
    expect(screenRecorders(harness)[0]?.endReason).toBe("takeStopped");
    expect(harness.room.screenStream).not.toBeNull();
    expect(shareTrack?.readyState).toBe("live");
    expect(published(harness, "screen_share")).toHaveLength(1);

    // take 2: a second segment from the same share
    harness.events.emit({ type: "take", take: recordingTake(2) });
    await until(() => screenRecorders(harness).length === 2 && harness.room.phase === "recording", "second segment");
    expect(harness.opened.screen).toBe(1);
    expect(screenRecorders(harness)[1]?.active).toBe(true);
    expect(harness.collector.count("POST", "/tracks")).toBe(6); // audio, camera and screen of take 1, then of take 2
  });

  it("stopping the share ends the segment and unpublishes it, the take goes on; sharing again is a new segment", async () => {
    const harness = await joinedRoom();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    await harness.room.shareScreen(); // started during the take: recorded at once
    await until(() => screenRecorders(harness).length === 1);
    await harness.room.stopSharing();
    expect(screenRecorders(harness)[0]?.endReason).toBe("stopped");
    expect(published(harness, "screen_share")).toHaveLength(0);
    expect(harness.recorders.filter((recorder) => recorder.kind !== "screen").every((recorder) => recorder.active)).toBe(true);
    await harness.room.shareScreen();
    await until(() => screenRecorders(harness).length === 2);
    expect(screenRecorders(harness)[1]?.active).toBe(true);
  });

  it("the browser's own Stop sharing ends the segment and the share", async () => {
    const harness = await joinedRoom();
    await harness.room.shareScreen();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => screenRecorders(harness).length === 1);
    harness.screens[0]?.getVideoTracks()[0]?.end();
    await until(() => screenRecorders(harness)[0]?.active === false, "segment ended");
    expect(harness.room.screenStream).toBeNull();
    expect(harness.room.screenControls.share).toBe(true);
    await until(() => published(harness, "screen_share").length === 0, "unpublished");
  });

  it("a participant outside the conversation and outside a take cannot share (nothing would use the screen)", async () => {
    h = createHarness({ callEnabled: true });
    await h.room.init();
    expect(h.room.screenControls.share).toBe(false);
    await h.room.shareScreen();
    expect(h.opened.screen).toBe(0);
  });

  it("a refused picker leaves everything as it was and says so", async () => {
    const harness = await joinedRoom();
    harness.setEnv({
      openScreen: async () => {
        throw new Error("cancelled");
      },
    });
    await harness.room.shareScreen();
    expect(harness.room.screenStream).toBeNull();
    expect(harness.room.screenControls.share).toBe(true);
    expect(harness.room.notices.length).toBeGreaterThan(0);
  });
});

describe("the microphone warning", () => {
  async function feed(harness: Harness, peakDb: number, seconds: number, detail?: PeakDetail): Promise<void> {
    for (let step = 0; step < seconds * 10; step += 1) {
      harness.clock.nowMs += 100;
      harness.peaks.at(-1)?.listener?.(peakDb, detail);
    }
    await settle(2);
  }

  it("warns once about a silent recorded mic, can be dismissed, and comes back for a new state", async () => {
    const harness = await joinedRoom();
    expect(harness.peaks.length).toBeGreaterThan(0); // watched during the conversation already
    await feed(harness, -20, 3);
    expect(harness.room.micWarning).toBeNull();
    await feed(harness, -90, 8);
    expect(harness.room.micWarning).toBe("silent");
    harness.room.dismissMicWarning();
    expect(harness.room.micWarning).toBeNull();
    await feed(harness, -90, 3);
    expect(harness.room.micWarning).toBeNull(); // still the same state: stays dismissed
    await feed(harness, -20, 8);
    expect(harness.room.micWarning).toBeNull();
    await feed(harness, -0.2, 6);
    expect(harness.room.micWarning).toBe("clipping"); // a different state shows again
  });

  it("never calls a muted microphone silent", async () => {
    const harness = await joinedRoom();
    await harness.room.call?.toggleMic();
    await feed(harness, -90, 12);
    expect(harness.room.micWarning).toBeNull();
  });

  it("keeps watching across the take boundary with the same state", async () => {
    const harness = await joinedRoom();
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    await feed(harness, -90, 8);
    expect(harness.room.micWarning).toBe("silent");
    harness.events.emit({ type: "take", take: idleTake(1) });
    await until(() => harness.room.phase === "setup" && harness.room.missingToStart.length === 0);
    expect(harness.room.micWarning).toBe("silent");
  });

  it("without headphones it reads the call's echo-cancelled capture too: the other side from the speakers is not a quiet voice", async () => {
    const harness = await joinedRoom({}, "no");
    const processed = harness.processedMics[0]?.getAudioTracks()[0];
    expect(processed).toBeDefined();
    expect(harness.peaks.at(-1)?.speechTrack).toBe(processed);
    await feed(harness, -50, 20, { speechDb: -60, covered: true }); // the person listens; the raw mic hears the other side
    expect(harness.room.micWarning).toBeNull();
    await feed(harness, -50, 10, { speechDb: -20, covered: true }); // the person speaks, and the raw mic barely hears it
    expect(harness.room.micWarning).toBe("quiet");
  });

  it("when the call sends the raw clone (the browser shared the processing) the recorded mic alone decides", async () => {
    const harness = await joinedRoom({ rawMicProcessed: true }, "yes");
    await until(() => harness.processedMics[0]?.getAudioTracks()[0]?.readyState === "ended", "extra capture dropped");
    await settle(2);
    expect(harness.peaks.at(-1)?.speechTrack).toBeNull();
    await feed(harness, -36, 20); // a built-in laptop mic at a normal distance
    expect(harness.room.micWarning).toBeNull();
    await feed(harness, -48, 10);
    expect(harness.room.micWarning).toBe("quiet");
  });
});

describe("upload against the call", () => {
  const dataPuts = (harness: Harness): number => harness.collector.requests.filter((request) => request.method === "PUT").length;

  it("is full without a take or a call, trickle during a take in a call, paused on a poor connection, full again at the end of the take", async () => {
    const harness = await joinedRoom();
    expect(harness.room.uploadMode).toBe("full");
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording");
    expect(harness.room.uploadMode).toBe("trickle");
    harness.livekit.fire("ConnectionQualityChanged", "poor", harness.livekit.localParticipant);
    expect(harness.room.uploadMode).toBe("paused");
    harness.livekit.fire("ConnectionQualityChanged", "good", harness.livekit.localParticipant);
    expect(harness.room.uploadMode).toBe("trickle");
    harness.livekit.fire("ConnectionQualityChanged", "lost", harness.livekit.localParticipant);
    harness.events.emit({ type: "take", take: idleTake(1) });
    await until(() => harness.room.phase === "setup");
    expect(harness.room.uploadMode).toBe("full"); // take over: full at once, whatever the call quality
  });

  it("a paused upload sends nothing and resumes when the quality recovers", async () => {
    const harness = await joinedRoom({ recordingBytes: 5000 });
    harness.livekit.fire("ConnectionQualityChanged", "poor", harness.livekit.localParticipant);
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording" && harness.collector.tracks.size === 2);
    await settle(30);
    expect(dataPuts(harness)).toBe(0);
    expect(harness.room.uploader.statusOf(harness.recorders[0]?.recording as never).phase).toBe("paused");
    harness.livekit.fire("ConnectionQualityChanged", "good", harness.livekit.localParticipant);
    await until(() => dataPuts(harness) >= 2, "first batches sent");
  });

  it("the end of the take releases the paused uploads at once", async () => {
    const harness = await joinedRoom({ recordingBytes: 5000 });
    harness.livekit.fire("ConnectionQualityChanged", "poor", harness.livekit.localParticipant);
    harness.events.emit({ type: "take", take: recordingTake(1) });
    await until(() => harness.room.phase === "recording" && harness.collector.tracks.size === 2);
    harness.events.emit({ type: "take", take: idleTake(1) });
    await until(() => [...harness.collector.tracks.values()].every((track) => track.finalized), "finalized");
    expect([...harness.collector.tracks.values()].map((track) => track.endReason)).toEqual(["takeStopped", "takeStopped"]);
  });
});

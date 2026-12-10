import { describe, expect, it, vi } from "vitest";
import {
  createMicGainGraph,
  MIC_GAIN_MAX_PERCENT,
  micGainFromPercent,
  type AudioGraphEnv,
} from "../../src/web/lib/call-audio-graph.js";
import { CALL_AUDIO_PREFS_KEY, clampVolumePercent, effectiveVolume, loadPrefs, savePrefs } from "../../src/web/lib/call-audio-prefs.js";

// ---- a fake Web Audio ------------------------------------------------------------

class FakeParam {
  value = 1;
  readonly targets: { value: number; at: number; timeConstant: number }[] = [];
  setTargetAtTime(value: number, at: number, timeConstant: number): void {
    this.targets.push({ value, at, timeConstant });
  }
}

class FakeNode {
  readonly outputs: FakeNode[] = [];
  disconnected = false;
  constructor(readonly kind: string) {}
  connect(to: FakeNode): void {
    this.outputs.push(to);
  }
  disconnect(): void {
    this.disconnected = true;
    this.outputs.length = 0;
  }
}

interface FakeTrack {
  stopped: boolean;
  stop(): void;
}

function fakeAudio(
  options: { initialState?: "running" | "suspended"; resumesTo?: "running" | "suspended"; throwOn?: string; noTrack?: boolean; denoiser?: "ok" | "unavailable" } = {},
) {
  const state = {
    contexts: [] as FakeContext[],
    track: { stopped: false, stop() { this.stopped = true; } } as FakeTrack,
    speechTrack: { stopped: false, stop() { this.stopped = true; } } as FakeTrack,
    sources: [] as { tracks: unknown[] }[],
    denoiser: null as { node: FakeNode; destroyed: boolean } | null,
    denoiserAsked: 0,
  };
  class FakeContext {
    state: string = options.initialState ?? "running";
    readonly currentTime = 12;
    closed = false;
    resumed = 0;
    readonly listeners: (() => void)[] = [];
    readonly gain = new FakeParam();
    readonly nodes: Record<string, FakeNode> = {};
    constructor(readonly contextOptions: unknown) {
      if (options.throwOn === "ctor") throw new Error("no audio");
      state.contexts.push(this);
    }
    async resume(): Promise<void> {
      this.resumed++;
      if (options.resumesTo === "running") this.state = "running";
      // "suspended" keeps it pending forever like a browser that waits for a gesture
      else if (options.resumesTo === "suspended") await new Promise(() => undefined);
    }
    async close(): Promise<void> {
      this.closed = true;
      this.state = "closed";
    }
    addEventListener(_type: string, listener: () => void): void {
      this.listeners.push(listener);
    }
    createMediaStreamSource(stream: { tracks: unknown[] }): FakeNode {
      state.sources.push(stream);
      return (this.nodes.source = new FakeNode("source"));
    }
    createGain(): FakeNode & { gain: FakeParam } {
      return Object.assign((this.nodes.gain = new FakeNode("gain")), { gain: this.gain });
    }
    createDynamicsCompressor(): FakeNode & { threshold: FakeParam; knee: FakeParam; ratio: FakeParam; attack: FakeParam; release: FakeParam } {
      return Object.assign((this.nodes.limiter = new FakeNode("limiter")), {
        threshold: new FakeParam(),
        knee: new FakeParam(),
        ratio: new FakeParam(),
        attack: new FakeParam(),
        release: new FakeParam(),
      });
    }
    /** The graph makes the speech tap first, then the published output. */
    createMediaStreamDestination(): FakeNode & { stream: { getAudioTracks(): FakeTrack[] } } {
      const speech = this.nodes.speech === undefined;
      const node = new FakeNode(speech ? "speech" : "destination");
      this.nodes[speech ? "speech" : "destination"] = node;
      const track = speech ? state.speechTrack : state.track;
      return Object.assign(node, { stream: { getAudioTracks: () => (options.noTrack ? [] : [track]) } });
    }
  }
  class FakeStream {
    constructor(readonly tracks: unknown[]) {}
  }
  const denoiser = async (): Promise<unknown> => {
    state.denoiserAsked++;
    if (options.denoiser !== "ok") return null;
    const built = { node: new FakeNode("denoiser"), destroyed: false };
    state.denoiser = built;
    return { node: built.node, destroy: () => (built.destroyed = true) };
  };
  const env = { AudioContext: FakeContext, MediaStream: FakeStream, denoiser } as unknown as AudioGraphEnv;
  return { env, state };
}

const source = { id: "clone" } as unknown as MediaStreamTrack;

describe("microphone gain", () => {
  it("is the percentage as a linear gain, held to 0..1000 %, and 100 % for anything that is not a number", () => {
    expect(micGainFromPercent(100)).toBe(1);
    expect(micGainFromPercent(250)).toBe(2.5);
    expect(micGainFromPercent(0)).toBe(0);
    expect(micGainFromPercent(-40)).toBe(0);
    expect(micGainFromPercent(50_000)).toBe(MIC_GAIN_MAX_PERCENT / 100);
    expect(micGainFromPercent(Number.NaN)).toBe(1);
  });

  it("reaches +20 dB, which a microphone 36 dB under the others (a real project) needs more of than +12 dB", () => {
    const db = (gain: number): number => 20 * Math.log10(gain);
    expect(db(micGainFromPercent(MIC_GAIN_MAX_PERCENT))).toBeCloseTo(20, 5);
    expect(db(4)).toBeLessThan(36 - 20); // the 400 % of the first plan leaves a gap of 24 dB
  });
});

const plain = (gainPercent: number) => ({ gainPercent, withDenoiser: false, denoise: false });

describe("createMicGainGraph", () => {
  it("wires source, gain, limiter and destination, starts at the asked gain and publishes the destination's track", async () => {
    const audio = fakeAudio();
    const graph = await createMicGainGraph(source, plain(300), audio.env);
    const context = audio.state.contexts[0];
    expect(graph?.track).toBe(audio.state.track);
    expect(graph?.denoiser).toBe(false);
    expect(audio.state.denoiserAsked).toBe(0);
    expect(audio.state.sources[0]?.tracks).toEqual([source]);
    const nodes = context?.nodes ?? {};
    expect(nodes.source?.outputs).toEqual([nodes.gain, nodes.speech]);
    expect(nodes.gain?.outputs).toEqual([nodes.limiter]);
    expect(nodes.limiter?.outputs).toEqual([nodes.destination]);
    expect(graph?.speech).toBe(audio.state.speechTrack);
    expect(context?.gain.value).toBe(3);
  });

  it("puts the noise suppressor between the source and the gain, and switches it out and in without a new track", async () => {
    const audio = fakeAudio({ denoiser: "ok" });
    const graph = await createMicGainGraph(source, { gainPercent: 100, withDenoiser: true, denoise: true }, audio.env);
    const nodes = audio.state.contexts[0]?.nodes ?? {};
    const suppressor = audio.state.denoiser?.node;
    expect(graph?.denoiser).toBe(true);
    expect(nodes.source?.outputs).toEqual([suppressor]);
    // the speech tap reads the cleaned microphone, before the gain (and the mute, which acts on the published track)
    expect(suppressor?.outputs).toEqual([nodes.gain, nodes.speech]);
    graph?.setDenoise(false);
    expect(nodes.source?.outputs).toEqual([nodes.gain, nodes.speech]);
    graph?.setDenoise(true);
    expect(nodes.source?.outputs).toEqual([suppressor]);
    expect(graph?.track).toBe(audio.state.track);
    graph?.close();
    expect(audio.state.denoiser?.destroyed).toBe(true);
    expect(audio.state.speechTrack.stopped).toBe(true);
  });

  it("builds the suppressor switched out when it is turned off, so turning it on needs no new graph", async () => {
    const audio = fakeAudio({ denoiser: "ok" });
    const graph = await createMicGainGraph(source, { gainPercent: 100, withDenoiser: true, denoise: false }, audio.env);
    const nodes = audio.state.contexts[0]?.nodes ?? {};
    expect(nodes.source?.outputs).toEqual([nodes.gain, nodes.speech]);
    graph?.setDenoise(true);
    expect(nodes.source?.outputs).toEqual([audio.state.denoiser?.node]);
  });

  it("still carries the microphone, without the suppressor, when the suppressor cannot be built", async () => {
    const audio = fakeAudio({ denoiser: "unavailable" });
    const graph = await createMicGainGraph(source, { gainPercent: 100, withDenoiser: true, denoise: true }, audio.env);
    const nodes = audio.state.contexts[0]?.nodes ?? {};
    expect(graph?.denoiser).toBe(false);
    expect(nodes.source?.outputs).toEqual([nodes.gain, nodes.speech]);
    graph?.setDenoise(true);
    expect(nodes.source?.outputs).toEqual([nodes.gain, nodes.speech]);
  });

  it("runs at 48 kHz, the rate of Opus and of the suppressor, and sends one channel", async () => {
    const audio = fakeAudio();
    await createMicGainGraph(source, plain(100), audio.env);
    const context = audio.state.contexts[0];
    expect(context?.contextOptions).toMatchObject({ sampleRate: 48_000 });
    expect(context?.nodes.destination).toMatchObject({ channelCount: 1, channelCountMode: "explicit" });
  });

  it("changes the gain with a short ramp (no click) and clamps it", async () => {
    const audio = fakeAudio();
    const graph = await createMicGainGraph(source, plain(100), audio.env);
    graph?.setGain(150);
    graph?.setGain(1e6);
    const targets = audio.state.contexts[0]?.gain.targets ?? [];
    expect(targets.map((target) => target.value)).toEqual([1.5, 10]);
    expect(targets[0]).toMatchObject({ at: 12, timeConstant: 0.015 });
  });

  it("close() stops the output track and the context but leaves the source to its owner", async () => {
    const audio = fakeAudio();
    const stop = vi.fn();
    const owned = { stop } as unknown as MediaStreamTrack;
    const graph = await createMicGainGraph(owned, plain(100), audio.env);
    graph?.close();
    expect(audio.state.track.stopped).toBe(true);
    expect(audio.state.contexts[0]?.closed).toBe(true);
    expect(audio.state.contexts[0]?.nodes.source?.disconnected).toBe(true);
    expect(stop).not.toHaveBeenCalled();
  });

  it("returns null without Web Audio", async () => {
    expect(await createMicGainGraph(source, plain(100), null)).toBeNull();
  });

  it("waits for a suspended context to resume, and uses it when it does", async () => {
    const audio = fakeAudio({ initialState: "suspended", resumesTo: "running" });
    expect(await createMicGainGraph(source, plain(100), audio.env)).not.toBeNull();
    expect(audio.state.contexts[0]?.resumed).toBe(1);
  });

  it("gives up on a context that stays suspended (it would send silence) and closes it", async () => {
    const audio = fakeAudio({ initialState: "suspended", resumesTo: "suspended" });
    expect(await createMicGainGraph(source, plain(100), audio.env, 5)).toBeNull();
    expect(audio.state.contexts[0]?.closed).toBe(true);
  });

  it("returns null when the destination has no track, or when anything throws, and leaves no context or suppressor behind", async () => {
    const noTrack = fakeAudio({ noTrack: true, denoiser: "ok" });
    expect(await createMicGainGraph(source, { gainPercent: 100, withDenoiser: true, denoise: true }, noTrack.env)).toBeNull();
    expect(noTrack.state.contexts[0]?.closed).toBe(true);
    expect(noTrack.state.denoiser?.destroyed).toBe(true);
    expect(await createMicGainGraph(source, plain(100), fakeAudio({ throwOn: "ctor" }).env)).toBeNull();
  });

  it("resumes a context the browser suspends later", async () => {
    const audio = fakeAudio();
    await createMicGainGraph(source, plain(100), audio.env);
    const context = audio.state.contexts[0];
    if (!context) throw new Error("no context");
    context.state = "suspended";
    for (const listener of context.listeners) listener();
    expect(context.resumed).toBe(1);
  });
});

describe("sound settings storage", () => {
  const store = (initial: string | null) => {
    let value = initial;
    return {
      read: () => value,
      storage: {
        getItem: (key: string) => (key === CALL_AUDIO_PREFS_KEY ? value : null),
        setItem: (key: string, next: string) => {
          if (key === CALL_AUDIO_PREFS_KEY) value = next;
        },
      },
    };
  };

  it("starts from the defaults when nothing, garbage or no storage is there", () => {
    const defaults = { micGainPercent: 100, noiseSuppression: true, masterVolumePercent: 100, volumes: {} };
    expect(loadPrefs(null)).toEqual(defaults);
    expect(loadPrefs(store(null).storage)).toEqual(defaults);
    expect(loadPrefs(store("{not json").storage)).toEqual(defaults);
    expect(loadPrefs(store("[1,2]").storage)).toEqual(defaults);
  });

  it("keeps what is valid and repairs what is not, one field at a time", () => {
    const saved = JSON.stringify({ micGainPercent: 5000, micGainProcessed: true, noiseSuppression: "yes", masterVolumePercent: "loud", volumes: { bea: 400, cy: "x", dan: 20 } });
    expect(loadPrefs(store(saved).storage)).toEqual({ micGainPercent: 1000, noiseSuppression: true, masterVolumePercent: 100, volumes: { bea: 300, dan: 20 } });
  });

  it("drops a mic gain saved while headphones sent the raw microphone (before S-1218), and keeps the listening volumes", () => {
    const saved = JSON.stringify({ micGainPercent: 800, masterVolumePercent: 150, volumes: { bea: 200 } });
    expect(loadPrefs(store(saved).storage)).toEqual({ micGainPercent: 100, noiseSuppression: true, masterVolumePercent: 150, volumes: { bea: 200 } });
  });

  it("round-trips, and a storage that refuses to write does not break anything", () => {
    const s = store(null);
    savePrefs(s.storage, { micGainPercent: 220, noiseSuppression: false, masterVolumePercent: 90, volumes: { bea: 150 } });
    expect(loadPrefs(s.storage)).toEqual({ micGainPercent: 220, noiseSuppression: false, masterVolumePercent: 90, volumes: { bea: 150 } });
    expect(() =>
      savePrefs(
        {
          getItem: () => null,
          setItem: () => {
            throw new Error("quota");
          },
        },
        { micGainPercent: 100, noiseSuppression: true, masterVolumePercent: 100, volumes: {} },
      ),
    ).not.toThrow();
  });

  it("multiplies master and personal volume, matches names without regard to case and space, and clamps to 0..300 %", () => {
    const prefs = { masterVolumePercent: 200, volumes: { bea: 150 } };
    expect(effectiveVolume(prefs, " BEA ")).toBe(3);
    expect(effectiveVolume(prefs, "Cy")).toBe(2);
    expect(clampVolumePercent(301)).toBe(300);
    expect(clampVolumePercent(-1)).toBe(0);
    expect(clampVolumePercent(Number.NaN)).toBe(100);
  });
});

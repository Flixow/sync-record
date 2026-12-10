"""Measures runs of tests/e2e/call-audio-quality.spec.ts (README.md in this directory).

  analyze.py WORK LABEL...   (each WORK/runs/LABEL has received.webm, recorded.webm, stats.json; clips go to WORK/clips)

No sample alignment is needed (the receiver's jitter buffer stretches time a few ms at a time, which defeats waveform alignment);
every number comes from the signal itself, over everything after its first 2 s, in 20 ms frames:
  floor   RMS dBFS of the quietest 10 % of frames (the pauses between words: the clean passage is silent ~20 % of the time)
  hiss    RMS dBFS above 4 kHz in those same frames
  speech  RMS dBFS of the loudest 40 % of frames
  SNR     speech - floor
  DNSMOS  P.835 SIG/BAK/OVRL and P.808 (Microsoft DNS-Challenge ONNX models, CC BY 4.0), 16 kHz, 9 s hops, over the 30 s clip
The clip (30 s, 48 kHz, 16-bit) starts where the spoken passage starts (found by correlating the band under 1 kHz with the clean
speech), so the clips can be compared side by side. A JSON line per signal goes to stdout."""
import json
import os
import subprocess
import sys

import librosa
import numpy as np
import onnxruntime as ort
import soundfile as sf
from scipy.signal import butter, fftconvolve, sosfilt

FS = 48000
FRAME = 960  # 20 ms
SKIP = 2 * FS


def load(path):
    """Mono float64 at 48 kHz; for a two-channel file also the largest difference between the channels."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ar", str(FS), "-f", "f64le", "-"], check=True, capture_output=True).stdout
    channels = int(subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0", path], check=True, capture_output=True, text=True).stdout.strip())
    x = np.frombuffer(raw, dtype="<f8").reshape(-1, channels)
    side = float(np.max(np.abs(x[:, 0] - x[:, 1]))) if channels > 1 else 0.0
    return x[:, 0].copy(), side


def db(power):
    return 10 * np.log10(power + 1e-20)


def passage_start(x, clean):
    """The first sample after SKIP where the looped passage starts, from the band under 1 kHz of an 8 s stretch."""
    low = butter(4, 1000, "lowpass", fs=FS, output="sos")
    period = len(clean)
    loop = sosfilt(low, np.concatenate([clean, clean]))
    w = sosfilt(low, x[SKIP : SKIP + 8 * FS])
    corr = fftconvolve(loop, w[::-1], mode="valid")[:period]
    pos = int(np.argmax(np.abs(corr)))  # x[SKIP] is at clean position `pos`
    return SKIP + (period - pos) % period


class Dnsmos:
    def __init__(self, model_dir):
        self.primary = ort.InferenceSession(os.path.join(model_dir, "sig_bak_ovr.onnx"))
        self.p808 = ort.InferenceSession(os.path.join(model_dir, "model_v8.onnx"))

    def __call__(self, x48):
        audio = librosa.resample(x48, orig_sr=FS, target_sr=16000)
        seg_len = int(9.01 * 16000)
        sig, bak, ovr, p808 = [], [], [], []
        for start in range(0, len(audio) - seg_len + 1, 16000):
            seg = audio[start : start + seg_len].astype("float32")
            mel = librosa.feature.melspectrogram(y=seg[:-160], sr=16000, n_fft=321, hop_length=160, n_mels=120)
            mel = ((librosa.power_to_db(mel, ref=np.max) + 40) / 40).T.astype("float32")
            p808.append(self.p808.run(None, {"input_1": mel[np.newaxis]})[0][0][0])
            s, b, o = self.primary.run(None, {"input_1": seg[np.newaxis]})[0][0]
            sig.append(np.poly1d([-0.08397278, 1.22083953, 0.0052439])(s))
            bak.append(np.poly1d([-0.13166888, 1.60915514, -0.39604546])(b))
            ovr.append(np.poly1d([-0.06766283, 1.11546468, 0.04602535])(o))
        return {"SIG": float(np.mean(sig)), "BAK": float(np.mean(bak)), "OVRL": float(np.mean(ovr)), "P808": float(np.mean(p808))}


def measure(name, x, clean, dnsmos, clips, clip_name, side=0.0):
    body = x[SKIP:]
    m = len(body) // FRAME
    power = np.mean(body[: m * FRAME].reshape(m, FRAME) ** 2, axis=1)
    hi = np.mean(sosfilt(butter(4, 4000, "highpass", fs=FS, output="sos"), body)[: m * FRAME].reshape(m, FRAME) ** 2, axis=1)
    quiet = power <= np.percentile(power, 10)
    loud = power >= np.percentile(power, 60)
    begin = passage_start(x, clean)
    if begin + 30 * FS > len(x):
        begin -= len(clean)
    clip = x[max(SKIP, begin) : max(SKIP, begin) + 30 * FS]
    result = {
        "signal": name,
        "speech_dbfs": round(db(np.mean(power[loud])), 1),
        "floor_dbfs": round(db(np.mean(power[quiet])), 1),
        "hiss_4k_dbfs": round(db(np.mean(hi[quiet])), 1),
        "snr_db": round(db(np.mean(power[loud])) - db(np.mean(power[quiet])), 1),
        "peak_dbfs": round(20 * np.log10(np.max(np.abs(body)) + 1e-12), 1),
        **{k: round(v, 2) for k, v in dnsmos(clip).items()},
        "seconds": round(len(body) / FS, 1),
        "stereo_diff_max": round(side, 4),
    }
    if clips and clip_name:
        sf.write(os.path.join(clips, clip_name), np.clip(clip, -1, 1), FS, subtype="PCM_16")
    return result


def main():
    work = os.path.abspath(sys.argv[1])
    input_dir, clips = os.path.join(work, "input"), os.path.join(work, "clips")
    os.makedirs(clips, exist_ok=True)
    clean, _ = load(os.path.join(input_dir, "clean.wav"))
    noisy, _ = load(os.path.join(input_dir, "noisy.wav"))
    dnsmos = Dnsmos(os.path.join(work, "dnsmos"))
    rows = [
        measure("input-clean", np.concatenate([clean] * 3), clean, dnsmos, None, None),
        measure("input-noisy", np.concatenate([noisy] * 3), clean, dnsmos, clips, "01-input-noisy-mic.wav"),
    ]
    for label in sys.argv[2:]:
        run = os.path.join(work, "runs", label)
        stats = json.load(open(os.path.join(run, "stats.json")))
        for kind in ("received", "recorded"):
            x, side = load(os.path.join(run, f"{kind}.webm"))
            row = measure(f"{label}/{kind}", x, clean, dnsmos, clips, f"{label}-{kind}.wav", side)
            if kind == "received":
                row["sent_kbps"] = round(stats["sentKbps"], 1)
                track = stats["senderTracks"][0] if stats["senderTracks"] else {}
                row["sent_track"] = {k: track.get(k) for k in ("label", "channelCount", "sampleRate")}
                row["captures"] = stats["micCaptures"]
                inbound = stats["receiverInbound"]
                row["concealed_pct"] = round(100 * sum(i["concealedSamples"] for i in inbound) / max(1, sum(i["totalSamplesReceived"] for i in inbound)), 2)
            else:
                row["recorded_settings"] = stats.get("recordedSettings")
            rows.append(row)
    for row in rows:
        print(json.dumps(row, ensure_ascii=False))


if __name__ == "__main__":
    main()

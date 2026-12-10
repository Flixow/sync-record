"""The numbers of analyze.py for single files (README.md in this directory).

  measure_wav.py WORK [--rnnoise] FILE...

Each FILE (anything ffmpeg reads) is measured after its first 2 s, like a call run. With --rnnoise each one is also run through
RNNoise (pyrnnoise, the xiph model) and measured again: what the ML suppressor would make of that signal, offline.
"""
import json
import os
import sys

import numpy as np

import analyze


def rnnoise(x):
    from pyrnnoise import RNNoise  # only this mode needs it

    pcm = np.clip(np.round(x * 32767), -32768, 32767).astype(np.int16)
    frames = RNNoise(analyze.FS).denoise_chunk(pcm[np.newaxis, :])
    return np.concatenate([np.asarray(frame).reshape(-1) for _, frame in frames]).astype(np.float64) / 32768


def main():
    work = os.path.abspath(sys.argv[1])
    args = sys.argv[2:]
    with_rnnoise = "--rnnoise" in args
    files = [arg for arg in args if arg != "--rnnoise"]
    dnsmos = analyze.Dnsmos(os.path.join(work, "dnsmos"))
    clean, _ = analyze.load(os.path.join(work, "input", "clean.wav"))
    for path in files:
        name = os.path.splitext(os.path.basename(path))[0]
        x, side = analyze.load(path)
        print(json.dumps(analyze.measure(name, x, clean, dnsmos, None, None, side)), flush=True)
        if with_rnnoise:
            print(json.dumps(analyze.measure(f"{name}+rnnoise", rnnoise(x), clean, dnsmos, None, None)), flush=True)


if __name__ == "__main__":
    main()

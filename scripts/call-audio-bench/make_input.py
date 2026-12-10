"""make_input.py WORK: builds the bench's microphone input from WORK/src/lampart.wav (fetch.sh) into WORK/input.

30 s of freely licensed speech (CC BY 4.0, Wikimedia Commons "Lampart-czyta-Anna-Bugajska.wav") at the level of a raw microphone,
plus the steady broadband hiss of a noisy microphone/preamp and a fan. Writes clean.wav (the reference), noisy.wav (what Chrome plays
as the fake microphone) and noise-only.wav. Deterministic (fixed seed)."""
import os
import sys
import numpy as np
import soundfile as sf
from scipy.signal import resample_poly, lfilter, butter, sosfilt

work = os.path.abspath(sys.argv[1])
out = os.path.join(work, "input")
os.makedirs(out, exist_ok=True)
x, sr = sf.read(os.path.join(work, "src", "lampart.wav"), dtype="float64")
assert sr == 44100
seg = x[0 : int(30.0 * sr)]
seg = resample_poly(seg, 160, 147)  # 44.1 kHz -> 48 kHz
fs = 48000
lead = np.zeros(int(0.5 * fs))
clean = np.concatenate([lead, seg, lead])
clean *= 10 ** (-12 / 20) / np.max(np.abs(clean))  # raw microphone, speech peaks at -12 dBFS

rng = np.random.default_rng(1218)
n = len(clean)
# pink noise (Voss-McCartney approximation by filtering white noise, Paul Kellet's coefficients)
white = rng.standard_normal(n)
b = [0.049922035, -0.095993537, 0.050612699, -0.004408786]
a = [1, -2.494956002, 2.017265875, -0.522189400]
pink = lfilter(b, a, white)
pink /= np.sqrt(np.mean(pink**2))
# preamp hiss: white noise above 2 kHz
hiss = sosfilt(butter(4, 2000, "highpass", fs=fs, output="sos"), rng.standard_normal(n))
hiss /= np.sqrt(np.mean(hiss**2))
# fan rumble: low band noise
fan = sosfilt(butter(2, [80, 400], "bandpass", fs=fs, output="sos"), rng.standard_normal(n))
fan /= np.sqrt(np.mean(fan**2))
db = lambda v: 10 ** (v / 20)
noise = db(-52) * pink + db(-50) * hiss + db(-56) * fan
noisy = clean + noise

def rms_db(v):
    return 20 * np.log10(np.sqrt(np.mean(v**2)) + 1e-12)

sf.write(f"{out}/clean.wav", clean, fs, subtype="PCM_16")
sf.write(f"{out}/noisy.wav", noisy, fs, subtype="PCM_16")
sf.write(f"{out}/noise-only.wav", noise, fs, subtype="PCM_16")
print(f"clean rms {rms_db(clean):.1f} dBFS peak {20*np.log10(np.max(np.abs(clean))):.1f}; noise rms {rms_db(noise):.1f} dBFS; noisy peak {20*np.log10(np.max(np.abs(noisy))):.1f}; length {n/fs:.2f} s")

"""Synthetic "dogs" for testing the grouping (nothing here is a model of real dogs; it only has barks that differ in
pitch, timbre and rhythm). A bark is a harmonic source with a pitch contour, two resonances (formants) and some
breath noise, with an attack and decay. Scenes mix bark trains of several dogs with background noise and go through
a G.711 (mu-law, 8 kHz) round trip like the camera audio, then are resampled to 16 kHz as the worker does."""
import subprocess
import numpy as np

SR = 16000

# name: f0 start/end Hz, formants Hz, breath (0..1), duration s, interval between barks in a burst s, barks per burst
DOGS = {
    "big":    dict(f0=(190, 140), formants=(650, 1500), breath=0.25, dur=0.30, ibi=0.60, burst=(4, 9)),
    "small":  dict(f0=(620, 780), formants=(1600, 2900), breath=0.10, dur=0.13, ibi=0.32, burst=(6, 16)),
    "medium": dict(f0=(340, 300), formants=(950, 2200), breath=0.55, dur=0.20, ibi=0.85, burst=(3, 6)),
    "medium_b": dict(f0=(330, 292), formants=(930, 2150), breath=0.52, dur=0.21, ibi=0.80, burst=(3, 6)),  # nearly the same voice as "medium"
    "hoarse": dict(f0=(280, 240), formants=(800, 1800), breath=0.80, dur=0.24, ibi=0.45, burst=(3, 8)),
}


def bark(dog, rng, sr=SR):
    d = DOGS[dog] if isinstance(dog, str) else dog
    dur = d["dur"] * rng.uniform(0.85, 1.15)
    n = int(dur * sr)
    t = np.arange(n) / sr
    j = rng.uniform(0.93, 1.07)
    f0 = np.linspace(d["f0"][0], d["f0"][1], n) * j
    phase = 2 * np.pi * np.cumsum(f0) / sr
    src = sum(np.sin(h * phase) / h ** 0.8 for h in range(1, 40) if h * f0.max() < 3800)
    noise = rng.normal(0, 1, n)
    sig = (1 - d["breath"]) * src / max(np.max(np.abs(src)), 1e-9) + d["breath"] * noise / 3
    # resonances: sum of band-pass shaped copies in the spectral domain
    nf = 1 << (n - 1).bit_length()
    spec = np.fft.rfft(sig, nf)
    fr = np.fft.rfftfreq(nf, 1 / sr)
    shape = sum(np.exp(-0.5 * ((fr - f * rng.uniform(0.95, 1.05)) / (0.18 * f)) ** 2) for f in d["formants"]) + 0.08
    sig = np.fft.irfft(spec * shape, nf)[:n]
    env = np.minimum(1, t / 0.012) * np.exp(-3.2 * t / dur) * np.minimum(1, (dur - t) / 0.02)
    sig = sig * env
    return (sig / max(np.max(np.abs(sig)), 1e-9)).astype(np.float32)


def scene(events, total_s, rng, noise_db=-38.0, wind=0.0, sr=SR):
    """events: [(dog_name_or_params, start_s, level 0..1)] -> (float32 audio, truth list of (dog, start_s, end_s))."""
    y = np.zeros(int(total_s * sr), dtype=np.float32)
    truth = []
    for dog, t0, lvl in events:
        b = bark(dog, rng, sr)
        a = int(t0 * sr)
        if a + len(b) > len(y):
            continue
        y[a:a + len(b)] += b * lvl
        truth.append((dog if isinstance(dog, str) else "custom", t0, t0 + len(b) / sr))
    bg = rng.normal(0, 1, len(y)).astype(np.float32) * 10 ** (noise_db / 20)
    if wind > 0:  # slow low-frequency rumble with gusts
        k = np.convolve(rng.normal(0, 1, len(y)), np.ones(400) / 400, "same")
        gust = 0.5 + 0.5 * np.sin(2 * np.pi * np.arange(len(y)) / sr / rng.uniform(4, 9))
        bg += (k * gust * wind).astype(np.float32)
    return (y + bg).astype(np.float32), truth


def g711_roundtrip(y, sr=SR, camera_rate=8000, out_sr=None):
    """Encode like the camera (mu-law, 8 kHz), decode, and bring back to `out_sr` (default `sr`; the worker uses 16 kHz,
    stored chunks stay at 8 kHz)."""
    pcm = (np.clip(y, -1, 1) * 32767).astype("<i2").tobytes()
    enc = subprocess.run(["ffmpeg", "-v", "error", "-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "-", "-ar", str(camera_rate), "-c:a", "pcm_mulaw", "-f", "mulaw", "-"],
                         input=pcm, capture_output=True)
    assert enc.returncode == 0, enc.stderr
    dec = subprocess.run(["ffmpeg", "-v", "error", "-f", "mulaw", "-ar", str(camera_rate), "-ac", "1", "-i", "-", "-ar", str(out_sr or sr), "-f", "f32le", "-"],
                         input=enc.stdout, capture_output=True)
    assert dec.returncode == 0, dec.stderr
    return np.frombuffer(dec.stdout, dtype=np.float32).copy()


def burst_events(dog, start_s, rng, level=(0.5, 0.9), n=None):
    """One burst of barks of one dog starting at start_s -> list of events."""
    d = DOGS[dog]
    n = n or int(rng.integers(d["burst"][0], d["burst"][1] + 1))
    t, ev = start_s, []
    for _ in range(n):
        ev.append((dog, t, float(rng.uniform(*level))))
        t += d["ibi"] * rng.uniform(0.8, 1.25) + d["dur"]
    return ev


def noise_event(rng, kind="slam", sr=SR):
    """A loud sound that is not a bark (a door slam or a cough-like burst), for episodes the owner rejects."""
    n = int((0.35 if kind == "slam" else 0.6) * sr)
    t = np.arange(n) / sr
    sig = rng.normal(0, 1, n) * np.exp(-t * (14 if kind == "slam" else 6))
    sig = np.convolve(sig, np.ones(6) / 6, "same")
    return (sig / max(np.max(np.abs(sig)), 1e-9) * 0.8).astype(np.float32)

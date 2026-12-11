"""Bark-count estimate (DESIGN 7.4): inside a detection segment, take the 0.5 to 4 kHz band envelope
in 10 ms steps and count peaks at least 6 dB above the local median and at least 0.25 s apart.
It is an estimate and is labelled as one.

Band edge. The audio reaches this code resampled to 16 kHz, but a camera that records at 8 kHz has nothing
above 4 kHz and a steep filter near it. The top of the band is therefore capped at 90% of the *native*
Nyquist frequency (3.6 kHz for 8 kHz audio); pass native_sr."""
import numpy as np

STEP_S = 0.010
WIN_S = 0.020
BAND = (500.0, 4000.0)
MIN_DB_ABOVE_MEDIAN = 6.0
MIN_SPACING_S = 0.25
MEDIAN_WINDOW_S = 1.0
NYQUIST_MARGIN = 0.9


def band_top(sr, native_sr=None):
    """Upper band edge in Hz: 4 kHz, but at most 90% of the Nyquist frequency of the rate the audio was recorded at."""
    return min(BAND[1], NYQUIST_MARGIN * (native_sr or sr) / 2.0, sr / 2.0)


def band_envelope_db(y, sr, native_sr=None):
    """Band power in dB per 10 ms step (20 ms Hann windows)."""
    win, hop = int(round(WIN_S * sr)), int(round(STEP_S * sr))
    if len(y) < win:
        return np.zeros(0)
    n = 1 + (len(y) - win) // hop
    idx = np.arange(win)[None, :] + hop * np.arange(n)[:, None]
    frames = y[idx] * np.hanning(win)[None, :]
    spec = np.abs(np.fft.rfft(frames, axis=1)) ** 2
    freqs = np.fft.rfftfreq(win, 1.0 / sr)
    band = (freqs >= BAND[0]) & (freqs <= band_top(sr, native_sr))
    return 10.0 * np.log10(spec[:, band].sum(axis=1) + 1e-12)


def _running_median(x, w):
    half = w // 2
    padded = np.pad(x, half, mode="edge")
    out = np.empty(len(x))
    for i in range(len(x)):
        out[i] = np.median(padded[i:i + 2 * half + 1])
    return out


def bark_peaks(y, sr=16000, native_sr=None):
    """Bark peaks inside a detection segment -> (peak step indexes sorted by time, envelope dB, running median dB).
    One step is STEP_S (10 ms). The count of the returned peaks is the bark estimate (count_barks)."""
    y = np.asarray(y, dtype=np.float32)
    env = band_envelope_db(y, sr, native_sr)
    if len(env) < 3:
        return [], env, np.zeros(len(env))
    med = _running_median(env, int(MEDIAN_WINDOW_S / STEP_S) | 1)
    thr = med + MIN_DB_ABOVE_MEDIAN
    cand = [i for i in range(1, len(env) - 1) if env[i] >= thr[i] and env[i] >= env[i - 1] and env[i] > env[i + 1]]
    cand.sort(key=lambda i: -env[i])
    min_gap = int(round(MIN_SPACING_S / STEP_S))
    chosen = []
    for i in cand:
        if all(abs(i - j) >= min_gap for j in chosen):
            chosen.append(i)
    return sorted(chosen), env, med


def count_barks(y, sr=16000, native_sr=None):
    return len(bark_peaks(y, sr, native_sr)[0])

import numpy as np
import pytest
import onsets

SR = 16000


def train(n, spacing, rng, noise=0.01, amp=0.3, freq=1200, width=0.1):
    y = rng.normal(0, noise, int((n * spacing + 1.0) * SR)).astype(np.float32)
    L = int(width * SR)
    t = np.arange(L) / SR
    for k in range(n):
        s = int((0.5 + k * spacing) * SR)
        y[s:s + L] += (amp * np.sin(2 * np.pi * freq * t) * np.hanning(L)).astype(np.float32)
    return y


@pytest.mark.parametrize("n,spacing", [(10, 0.3), (20, 0.5), (6, 0.8), (30, 0.25), (12, 1.2)])
def test_pulse_trains_are_counted_within_5_percent(n, spacing):
    for seed in (1, 2, 3):
        got = onsets.count_barks(train(n, spacing, np.random.default_rng(seed)), SR)
        assert abs(got - n) <= max(0.05 * n, 0), (n, spacing, got)


def test_noise_only_has_few_peaks_and_empty_input_zero():
    assert onsets.count_barks(np.zeros(100, dtype=np.float32), SR) == 0
    y = np.random.default_rng(0).normal(0, 0.01, 5 * SR).astype(np.float32)
    assert onsets.count_barks(y, SR) <= 3

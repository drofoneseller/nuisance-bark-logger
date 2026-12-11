"""A camera with G.711 audio records at 8 kHz. Chunks keep that rate; the worker resamples to 16 kHz in memory
for YAMNet, the onset band stays below the native Nyquist limit, episodes are 'local' (not approximate) and
excerpts are written at 8 kHz."""
import json, subprocess
from pathlib import Path
import numpy as np
import pytest
import media as M
import onsets as O
import worker as W
import yamnet as Y
from conftest import CFG
from test_worker import setup_session


def write_flac(path, y, rate):
    path.parent.mkdir(parents=True, exist_ok=True)
    p = subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(rate), "-ac", "1", "-i", "-", "-f", "flac", str(path), "-y"],
                       input=y.astype("<f4").tobytes(), capture_output=True)
    assert p.returncode == 0, p.stderr


def train(rate, n, spacing, freq, rng, noise=0.003):
    y = rng.normal(0, noise, int((n * spacing + 1.0) * rate)).astype(np.float32)
    L = int(0.12 * rate)
    t = np.arange(L) / rate
    for k in range(n):
        s = int((0.5 + k * spacing) * rate)
        y[s:s + L] += (0.4 * np.hanning(L) * np.sin(2 * np.pi * freq * t)).astype(np.float32)
    return y


def test_probe_and_decode_resample_in_memory(tmp_path):
    f = tmp_path / "c.flac"
    write_flac(f, np.zeros(8000 * 3, dtype=np.float32), 8000)
    assert M.probe_rate(f) == 8000
    assert len(W.decode(f)) == pytest.approx(16000 * 3, abs=64)  # 16 kHz for YAMNet; the stored file stays 8 kHz
    assert M.probe_rate(tmp_path / "missing.flac") == 16000


def test_band_top_is_below_the_native_nyquist():
    assert O.band_top(16000, 8000) == pytest.approx(3600)
    assert O.band_top(16000, 16000) == 4000
    assert O.band_top(16000, None) == 4000
    assert O.band_top(8000, 8000) <= 3600


def test_bark_count_from_8k_audio_resampled_to_16k(tmp_path):
    rng = np.random.default_rng(1)
    y8 = train(8000, 12, 0.5, 1200, rng)
    f = tmp_path / "t.flac"
    write_flac(f, y8, 8000)
    got = O.count_barks(W.decode(f), 16000, native_sr=8000)
    assert abs(got - 12) <= 1


def test_energy_between_cap_and_nyquist_is_ignored_at_8k():
    rng = np.random.default_rng(2)
    y = train(16000, 10, 0.5, 3850, rng)       # only in the filter skirt of an 8 kHz recording
    assert O.count_barks(y, 16000, native_sr=8000) <= 1
    assert O.count_barks(y, 16000, native_sr=None) >= 8


class FakeScorer:
    """Stands in for YAMNet: a window is a bark when it is loud."""
    names = ["Dog", "Speech"]; dog_idx = [0]; sha = "fake"

    class _I:
        def get_input_details(self): return [{"index": 0}]
        def get_output_details(self): return [{"index": 1}]
        def set_tensor(self, i, w): self.w = w
        def invoke(self): pass
        def get_tensor(self, i):
            return np.array([[0.9 if float(np.sqrt(np.mean(self.w ** 2))) > 0.05 else 0.0, 0.1]], dtype=np.float32)
    interp = _I()


def test_8k_chunks_end_to_end_local_episode_and_8k_excerpt(conn, tmp_path):
    setup_session(conn)
    root = tmp_path / "root"
    start = 1_700_000_000_000
    rng = np.random.default_rng(3)
    ids = []
    for i in range(2):
        y = train(8000, 6, 0.5, 1000, rng, noise=0.002)
        y = np.concatenate([y, np.zeros(8000 * 17, dtype=np.float32)])[:8000 * 20]
        f = root / "media" / "2026" / "11" / "11" / "1" / "1" / f"chunk-{i + 1:06d}.flac"
        write_flac(f, y, 8000)
        ids.append(conn.execute("""INSERT INTO files (kind, path, sha256, bytes, created_ms, device_id, session_id, chunk_index, span_start_ms, span_end_ms, source)
                                   VALUES ('chunk_flac', ?, ?, ?, 1, 1, 1, ?, ?, ?, 'local')""", (str(f.relative_to(root)), f"h{i}", f.stat().st_size, i + 1, start + i * 20_000, start + (i + 1) * 20_000)).lastrowid)
    conn.execute("INSERT INTO coverage_spans (device_id, start_ms, end_ms, state) VALUES (1, ?, ?, 'listening')", (start, start + 900_000))
    w = W.Worker(conn, root, CFG, FakeScorer())
    done = w.cycle()
    assert len(done) == 2
    dets = conn.execute("SELECT * FROM detections ORDER BY start_ms").fetchall()
    assert dets and {d["source"] for d in dets} == {"local"}
    # frame grid counted at 16 kHz: 40 s of audio -> (640000 - 15600) // 7680 + 1 frames over the two chunks
    assert sum(r["frames"] for r in conn.execute("SELECT frames FROM chunk_progress")) == (16000 * 40 - Y.WIN) // Y.HOP + 1
    assert all(d["barks_est"] is not None for d in dets)
    # one bark_features row per estimated bark, each tied to its detection (the voice grouping works from these)
    n_rows = conn.execute("SELECT COUNT(*) FROM bark_features").fetchone()[0]
    assert n_rows == sum(d["barks_est"] for d in dets) > 0
    assert conn.execute("SELECT COUNT(*) FROM bark_features b JOIN detections d ON d.id = b.detection_id WHERE b.onset_ms BETWEEN d.start_ms - 200 AND d.end_ms + 200").fetchone()[0] == n_rows
    ep = conn.execute("SELECT * FROM episodes").fetchone()
    assert ep["timing_source"] == "local" and ep["sources"] == "local" and ep["ring_clip_status"] == "not_applicable"
    assert json.loads(ep["flags"])["timing_approximate"] is False
    assert ep["excerpt_file_id"], "the cycle rendered the excerpt"
    ex = conn.execute("SELECT * FROM files WHERE id = ?", (ep["excerpt_file_id"],)).fetchone()
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", str(root / ex["path"])], capture_output=True, text=True).stdout
    assert int(out.strip()) == 8000
    assert json.loads(ex["derivation"])["sample_rate"] == 8000

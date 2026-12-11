import json, subprocess
from pathlib import Path
import numpy as np
import pytest
import worker as W
import yamnet as Y
from conftest import CFG, ROOT

HAVE_MODEL = (ROOT / "models" / "yamnet.tflite").exists()


def frames_of(y):
    """The windows a single pass over the whole signal would score."""
    return [y[s:s + Y.WIN] for s in range(0, len(y) - Y.WIN + 1, Y.HOP)]


@pytest.mark.parametrize("sizes", [[16000 * 60] * 3, [16000 * 7 + 13, 16000 * 5 + 1, 16000 * 11 + 4999, 20000], [100, 20000, 15599, 15600, 7680, 90000]])
def test_chunk_joining_loses_and_duplicates_no_frames(sizes):
    rng = np.random.default_rng(0)
    y = rng.normal(0, 0.1, sum(sizes)).astype(np.float32)
    want = frames_of(y)
    got, origin, tail = [], 0, np.zeros(0, dtype=np.float32)
    pos = 0
    for n in sizes:
        cur = y[pos:pos + n]
        pos += n
        ks = []
        for k, w in W.chunk_windows(tail, cur, origin):
            ks.append(k); got.append(w)
        assert W.usable_tail(origin, tail)
        origin += n
        tail = np.concatenate([tail, cur])[-(Y.WIN - 1):]
    assert len(got) == len(want)
    assert all(np.array_equal(a, b) for a, b in zip(got, want))


def test_plan_frames_boundaries():
    assert W.plan_frames(0, Y.WIN - 1) == (0, 0)
    assert W.plan_frames(0, Y.WIN) == (0, 1)
    k0, k1 = W.plan_frames(Y.WIN, 1)   # nothing new completes yet
    assert k1 - k0 == 0


def make_chunk(conn, root, idx, y, start_ms, session=1):
    d = Path(root) / "media" / "2026" / "11" / "11" / "1" / str(session)
    d.mkdir(parents=True, exist_ok=True)
    f = d / f"chunk-{idx:06d}.flac"
    p = subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", "16000", "-ac", "1", "-i", "-", "-f", "flac", str(f), "-y"], input=y.astype("<f4").tobytes(), capture_output=True)
    assert p.returncode == 0, p.stderr
    rel = str(f.relative_to(root))
    cur = conn.execute("""INSERT INTO files (kind, path, sha256, bytes, created_ms, device_id, session_id, chunk_index, span_start_ms, span_end_ms, source)
                          VALUES ('chunk_flac', ?, ?, ?, ?, 1, ?, ?, ?, ?, 'live')""", (rel, f"h{idx}", f.stat().st_size, start_ms, session, idx, start_ms, start_ms + int(len(y) / 16 )))
    return cur.lastrowid


def setup_session(conn):
    conn.execute("INSERT INTO runs (id, started_ms, last_alive_ms, host, versions_json, config_json) VALUES (1, 0, 0, 'h', '{}', '{}')")
    conn.execute("INSERT INTO sessions (id, run_id, device_id, opened_ms) VALUES (1, 1, 1, 0)")


@pytest.mark.skipif(not HAVE_MODEL, reason="model not downloaded")
def test_fill_only_chunks_yield_no_detections_and_rerun_is_idempotent(conn, tmp_path):
    setup_session(conn)
    root = tmp_path / "root"; root.mkdir()
    z = np.zeros(16000 * 20, dtype=np.float32)
    ids = [make_chunk(conn, root, i + 1, z, 1_000_000 + i * 20_000) for i in range(3)]
    w = W.Worker(conn, root, CFG, W.Scorer())
    done = w.cycle()
    assert len(done) == 3 and conn.execute("SELECT COUNT(*) c FROM detections").fetchone()["c"] == 0
    rows = conn.execute("SELECT * FROM chunk_progress ORDER BY file_id").fetchall()
    assert [r["session_end_smp"] for r in rows] == [320000, 640000, 960000]
    # frames over 60 s of audio on one grid: exactly floor((960000-15600)/7680)+1, none lost at the seams
    assert sum(r["frames"] for r in rows) == (960000 - Y.WIN) // Y.HOP + 1
    assert w.cycle() == []     # nothing pending
    # a forced re-run of one chunk must not duplicate rows
    conn.execute("DELETE FROM chunk_progress WHERE file_id = ?", (ids[1],))
    w.process(dict(conn.execute("SELECT * FROM files WHERE id = ?", (ids[1],)).fetchone()))
    assert conn.execute("SELECT COUNT(*) c FROM chunk_progress").fetchone()["c"] == 3


@pytest.mark.skipif(not HAVE_MODEL, reason="model not downloaded")
def test_tone_chunks_yield_no_bark_detections(conn, tmp_path):
    setup_session(conn)
    root = tmp_path / "root"; root.mkdir()
    t = np.arange(16000 * 15) / 16000
    make_chunk(conn, root, 1, (0.3 * np.sin(2 * np.pi * 440 * t)).astype(np.float32), 5_000_000)
    W.Worker(conn, root, CFG, W.Scorer()).cycle()
    assert conn.execute("SELECT COUNT(*) c FROM detections").fetchone()["c"] == 0


CAPTURES = Path(__import__("os").environ.get("RBL_SPIKE_CAPTURES", ROOT / "captures"))
SPIKE = sorted(CAPTURES.glob("*/*.flac")) if CAPTURES.exists() else []


@pytest.mark.skipif(not (HAVE_MODEL and SPIKE), reason="no model or no local spike capture")
def test_yamnet_on_a_local_spike_capture(conn, tmp_path):
    """Integration: classify the first minute of a spike capture split into two chunks; joined chunks must give
    the same frame count and (within a frame) the same hot frames as a single pass."""
    setup_session(conn)
    root = tmp_path / "root"; root.mkdir()
    y = W.decode(SPIKE[0])[:16000 * 60]
    half = len(y) // 2
    make_chunk(conn, root, 1, y[:half], 9_000_000); make_chunk(conn, root, 2, y[half:], 9_000_000 + half // 16)
    w = W.Worker(conn, root, CFG, W.Scorer())
    w.cycle()
    frames = sum(r["frames"] for r in conn.execute("SELECT frames FROM chunk_progress"))
    hot = sum(r["hot_frames"] for r in conn.execute("SELECT hot_frames FROM chunk_progress"))
    interp, names, dog = Y.load_model()
    sc = Y.frame_scores(interp, y)
    ref_hot = int((sc[:, dog].max(axis=1) >= 0.3).sum())
    assert frames == len(sc) and abs(hot - ref_hot) <= 1


def test_clip_detections_get_bark_estimates(conn, tmp_path):
    setup_session(conn)
    root = tmp_path / "root"; root.mkdir()
    rng = np.random.default_rng(3)
    y = rng.normal(0, 0.01, 16000 * 10).astype(np.float32)
    for k in range(5):
        s = int((1 + k * 0.6) * 16000); L = 1600
        y[s:s + L] += (0.3 * np.sin(2 * np.pi * 1200 * np.arange(L) / 16000) * np.hanning(L)).astype(np.float32)
    clip = root / "clips" / "c.wav"; clip.parent.mkdir(parents=True)
    subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", "16000", "-ac", "1", "-i", "-", str(clip)], input=y.astype("<f4").tobytes(), check=True)
    fid = conn.execute("INSERT INTO files (kind, path, sha256, bytes, created_ms, device_id, span_start_ms, span_end_ms) VALUES ('ring_clip','clips/c.wav','h',1,1,1,0,10000)").lastrowid
    conn.execute("""INSERT INTO detections (device_id, source, clip_file_id, media_start_s, media_end_s, start_ms, end_ms, peak_score, mean_score, hot_frames, model_sha256, threshold)
                    VALUES (1,'ring247',?,0.5,4.5,500,4500,0.9,0.7,4,'x',0.3)""", (fid,))
    w = W.Worker(conn, root, CFG, scorer=None)
    assert w.fill_clip_barks() == 1
    assert conn.execute("SELECT barks_est FROM detections").fetchone()["barks_est"] == 5

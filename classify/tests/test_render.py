import json, subprocess
from pathlib import Path
import numpy as np
import pytest
import render as R
import episodes as E
from conftest import CFG
from test_worker import make_chunk, setup_session


def test_png_has_requested_width_and_signature():
    y = (0.3 * np.sin(2 * np.pi * 800 * np.arange(16000 * 12) / 16000)).astype(np.float32)
    png = R.spectrogram_png(y, [(2, 4)], (1, 11), width=400, height=100)
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    w, h = int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big")
    assert (w, h) == (400, 100)


def test_excerpt_and_spectrogram_are_registered_as_derived_files(conn, tmp_path):
    setup_session(conn)
    root = tmp_path / "root"; root.mkdir()
    start = 1_700_000_000_000
    y = (0.2 * np.sin(2 * np.pi * 600 * np.arange(16000 * 20) / 16000)).astype(np.float32)
    c1 = make_chunk(conn, root, 1, y, start); c2 = make_chunk(conn, root, 2, y, start + 20_000)
    conn.execute("INSERT INTO coverage_spans (device_id, start_ms, end_ms, state) VALUES (1, ?, ?, 'listening')", (start, start + 600_000))
    for cid in (c1, c2):
        conn.execute("INSERT INTO chunk_progress (file_id, classified_ms, frames, hot_frames, session_end_smp) VALUES (?, 0, 0, 0, 0)", (cid,))
    for a, b in [(5, 8), (25, 28)]:
        conn.execute("""INSERT INTO detections (device_id, source, media_start_s, media_end_s, start_ms, end_ms, peak_score, mean_score, hot_frames, model_sha256, threshold)
                        VALUES (1,'live',0,1,?,?,0.8,0.6,2,'x',0.3)""", (start + a * 1000, start + b * 1000))
    E.recompute(conn, CFG, now_ms=start + 500_000)
    ep = conn.execute("SELECT * FROM episodes").fetchone()
    assert ep["status"] == "pending_review"
    assert R.render_pending(conn, root, CFG, now_ms=start + 500_000) == 1
    ep = conn.execute("SELECT * FROM episodes").fetchone()
    ex = conn.execute("SELECT * FROM files WHERE id = ?", (ep["excerpt_file_id"],)).fetchone()
    sp = conn.execute("SELECT * FROM files WHERE kind = 'spectrogram'").fetchone()
    assert ex["kind"] == "excerpt" and json.loads(ex["derived_from"]) == [c1, c2]
    d = json.loads(ex["derivation"])
    assert d["window_start_ms"] == ep["start_ms"] - 60_000 and d["audio_source"] == "live"
    assert json.loads(sp["derived_from"])[0] == ex["id"] and sp["sha256"]
    # excerpt covers the whole window: 5 s - 60 s .. 28 s + 60 s, and chunk 2 sits 20 s after chunk 1
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(root / ex["path"])], capture_output=True, text=True).stdout
    assert float(out) == pytest.approx((ep["end_ms"] - ep["start_ms"] + 120_000) / 1000, abs=0.2)
    assert (root / ex["path"]).stat().st_mode & 0o222 == 0
    # unchanged window: nothing new is rendered
    assert R.render_pending(conn, root, CFG, now_ms=start + 500_000) == 0

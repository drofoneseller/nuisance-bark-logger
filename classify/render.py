"""Episode excerpt (FLAC) and spectrogram (PNG), both registered as derived files.

The excerpt covers [start - pad_s, end + pad_s] on the wall clock: each live chunk is placed at its
recorded wall-clock start, gaps stay silent. If no live chunk covers the window (for example only a Ring
clip from an earlier phase does), the audio track of that clip is used instead. The excerpt is written at the
native sample rate of the chunks (8 kHz for a G.711 camera, 16 kHz for the earlier Ring chunks); nothing is
resampled upwards. The spectrogram axis follows the same rate."""
import json, struct, subprocess, time, zlib
from datetime import datetime, timezone
from pathlib import Path
import numpy as np

import db as D
import media as M

SR = 16000  # default only; every function takes the real rate


def _decode(path, sr=SR, start_s=None, dur_s=None):
    cmd = ["ffmpeg", "-v", "error"]
    if start_s is not None:
        cmd += ["-ss", f"{start_s:.3f}"]
    if dur_s is not None:
        cmd += ["-t", f"{dur_s:.3f}"]
    cmd += ["-i", str(path), "-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"]
    p = subprocess.run(cmd, capture_output=True)
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {p.stderr.decode()[:200]}")
    return np.frombuffer(p.stdout, dtype=np.float32)


def to_flac(y, sr=SR):
    """FLAC bytes. Written to a seekable temp file (not a pipe) so the header carries the total sample count."""
    import os, tempfile
    pcm = (np.clip(y, -1, 1) * 32767).astype("<i2").tobytes()
    fd, tmp = tempfile.mkstemp(suffix=".flac"); os.close(fd)
    try:
        p = subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "-", "-f", "flac", tmp], input=pcm, capture_output=True)
        if p.returncode != 0:
            raise RuntimeError(f"ffmpeg flac failed: {p.stderr.decode()[:200]}")
        return Path(tmp).read_bytes()
    finally:
        try: os.unlink(tmp)
        except OSError: pass


def assemble(conn, root, device_id, w0, w1):
    """-> (audio float32 for [w0, w1], source label, source file ids, sample rate)."""
    chunks = conn.execute("""SELECT * FROM files WHERE kind = 'chunk_flac' AND device_id = ? AND deleted_ms IS NULL
                             AND span_end_ms > ? AND span_start_ms < ? ORDER BY span_start_ms""", (device_id, w0, w1)).fetchall()
    chunks = [c for c in chunks if (Path(root) / c["path"]).exists()]
    if chunks:
        sr = M.probe_rate(Path(root) / chunks[0]["path"])  # one device, one rate; a stray chunk at another rate is resampled to it
        n = int((w1 - w0) / 1000 * sr)
        out = np.zeros(n, dtype=np.float32)
        for c in chunks:
            y = _decode(Path(root) / c["path"], sr)
            off = int(round((c["span_start_ms"] - w0) / 1000 * sr))
            a, b = max(off, 0), min(off + len(y), n)
            if b > a:
                out[a:b] = y[a - off:b - off]
        return out, "live", [c["id"] for c in chunks], sr
    clip = conn.execute("""SELECT f.* FROM files f WHERE f.kind = 'ring_clip' AND f.device_id = ? AND f.deleted_ms IS NULL
                           AND f.span_end_ms > ? AND f.span_start_ms < ? ORDER BY f.id LIMIT 1""", (device_id, w0, w1)).fetchone()
    if clip and (Path(root) / clip["path"]).exists():
        sr = M.probe_rate(Path(root) / clip["path"])
        n = int((w1 - w0) / 1000 * sr)
        y = _decode(Path(root) / clip["path"], sr)
        out = np.zeros(n, dtype=np.float32)
        off = int(round((clip["span_start_ms"] - w0) / 1000 * sr))
        a, b = max(off, 0), min(off + len(y), n)
        if b > a:
            out[a:b] = y[a - off:b - off]
        return out, "ring247-clip", [clip["id"]], sr
    return None, None, [], SR


# ---------- spectrogram ----------

def _png(rgb):
    h, w, _ = rgb.shape
    raw = b"".join(b"\x00" + rgb[r].tobytes() for r in range(h))
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")


def spectrogram_png(y, marks, episode_span, width=1600, height=160, sr=SR):
    """marks / episode_span are in seconds from the start of y. Returns PNG bytes of exactly `width` pixels,
    so a pixel x maps to time x/width * duration. Top rows: red bar where detections are, blue bar for the
    episode itself."""
    nfft = 512
    hop = max(80, int(len(y) / width))
    cols = np.arange(width) * hop
    win = np.hanning(nfft).astype(np.float32)
    yp = np.pad(y, (0, nfft + hop))
    spec = np.empty((nfft // 2 + 1, width), dtype=np.float32)
    for i, s in enumerate(cols):
        spec[:, i] = np.abs(np.fft.rfft(yp[s:s + nfft] * win)) ** 2 if s < len(y) else 0
    db = 10 * np.log10(spec + 1e-10)
    top = max(float(db.max()), -20.0)
    z = np.clip((db - (top - 70)) / 70, 0, 1)
    z = z[::-1]  # low frequencies at the bottom
    img = np.zeros((z.shape[0], width, 3), dtype=np.uint8)
    img[..., 0] = np.clip(z * 2.0, 0, 1) * 255
    img[..., 1] = np.clip(z * 2.0 - 0.6, 0, 1) * 255
    img[..., 2] = np.clip(0.35 + z * 0.4 - np.clip(z - 0.5, 0, 1), 0, 1) * 255 * (z > 0.02)
    # shrink the frequency axis to the target height
    idx = np.linspace(0, z.shape[0] - 1, height - 12).astype(int)
    img = img[idx]
    dur = len(y) / sr
    bar = np.zeros((12, width, 3), dtype=np.uint8)
    px = lambda t: int(round(t / dur * width)) if dur > 0 else 0
    es, ee = episode_span
    bar[6:12, max(px(es), 0):max(px(ee), px(es) + 1)] = (60, 120, 220)
    for a, b in marks:
        bar[0:6, max(px(a), 0):max(px(b), px(a) + 1)] = (230, 50, 50)
    return _png(np.concatenate([bar, img], axis=0))


# ---------- driver ----------

def _dated(prefix, ms, name):
    d = datetime.fromtimestamp(ms / 1000, timezone.utc)
    return Path(prefix) / f"{d.year:04d}" / f"{d.month:02d}" / f"{d.day:02d}" / name


def render_episode(conn, root, cfg, ep, now_ms):
    pad = int(cfg["episodes"]["pad_s"] * 1000)
    w0, w1 = ep["start_ms"] - pad, ep["end_ms"] + pad
    y, source, src_ids, sr = assemble(conn, root, ep["device_id"], w0, w1)
    if y is None:
        return False
    dets = conn.execute("SELECT start_ms, end_ms FROM detections WHERE episode_id = ? ORDER BY start_ms", (ep["id"],)).fetchall()
    marks = [((d["start_ms"] - w0) / 1000, (d["end_ms"] - w0) / 1000) for d in dets]
    deriv = {"tool": "classify/render.py", "episode_id": ep["id"], "window_start_ms": w0, "window_end_ms": w1,
             "sample_rate": sr, "audio_source": source, "episode_start_ms": ep["start_ms"], "episode_end_ms": ep["end_ms"]}
    flac = to_flac(y, sr)
    stem = f"episode-{ep['id']}-{w0}-{w1}"
    fid = D.register_file(conn, root, _dated("excerpts", w0, stem + ".flac"), flac, kind="excerpt", device_id=ep["device_id"],
                          span_start_ms=w0, span_end_ms=w1, source=source, derived_from=src_ids, derivation=deriv, retention="pinned", now_ms=now_ms)
    png = spectrogram_png(y, marks, ((ep["start_ms"] - w0) / 1000, (ep["end_ms"] - w0) / 1000), sr=sr)
    D.register_file(conn, root, _dated("excerpts", w0, stem + ".png"), png, kind="spectrogram", device_id=ep["device_id"],
                    span_start_ms=w0, span_end_ms=w1, source=source, derived_from=[fid] + src_ids, derivation=deriv, retention="pinned", now_ms=now_ms)
    conn.execute("UPDATE episodes SET excerpt_file_id = ?, updated_ms = ? WHERE id = ?", (fid, now_ms, ep["id"]))
    return True


def render_pending(conn, root, cfg, now_ms=None, limit=5):
    """Render the excerpt for pending episodes that have none, or whose window changed."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    pad = int(cfg["episodes"]["pad_s"] * 1000)
    done = 0
    for r in conn.execute("SELECT * FROM episodes WHERE status = 'pending_review' ORDER BY start_ms").fetchall():
        ep = dict(r)
        if ep["excerpt_file_id"]:
            old = conn.execute("SELECT derivation FROM files WHERE id = ?", (ep["excerpt_file_id"],)).fetchone()
            try:
                d = json.loads(old["derivation"])
                if d.get("window_start_ms") == ep["start_ms"] - pad and d.get("window_end_ms") == ep["end_ms"] + pad:
                    continue
            except Exception:
                pass
        if done >= limit:
            break
        try:
            done += 1 if render_episode(conn, root, cfg, ep, now_ms) else 0
        except Exception as e:
            print(json.dumps({"src": "worker", "msg": "render_failed", "episode": ep["id"], "message": str(e)[:200]}), flush=True)
    return done

#!/usr/bin/env python3
"""Classifier worker (no network). Loops over closed live chunks that have no chunk_progress row, in
session order; scores them with YAMNet; writes detections; rebuilds episodes; renders excerpts.

  python -I classify/worker.py --home <RBL_HOME> [--once] [--poll 5]

Frame grid. Chunks of one session are contiguous in audio, so frames are laid on one grid per session
(frame k covers samples [k*HOP, k*HOP+WIN)). A frame belongs to the chunk in which it completes, so every
frame is scored exactly once, with real audio on both sides of a chunk boundary (the previous chunk's last
WIN-1 samples are carried over). chunk_progress.session_end_smp is the grid position at the end of a chunk."""
import argparse, json, os, subprocess, sys, time
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import yamnet as Y  # noqa: E402
import db as D  # noqa: E402
import episodes as E  # noqa: E402
import onsets as O  # noqa: E402
import voices as V  # noqa: E402
import media as M  # noqa: E402

DEFAULTS = {
    "timezone": "America/Denver",
    "classifier": {"threshold": 0.3, "review_min_peak": 0.5},
    "episodes": {"merge_gap_s": 60, "pad_s": 60, "min_hot_frames": 3},
    "night": {"start": "22:00", "end": "07:00"},
    "storage": {"media_root": None},
}


def _merge(base, over):
    out = dict(base)
    for k, v in (over or {}).items():
        out[k] = _merge(base[k], v) if isinstance(base.get(k), dict) and isinstance(v, dict) else v
    return out


def load_settings(home):
    p = Path(home) / "config.json"
    raw = json.loads(p.read_text()) if p.exists() else {}
    return _merge(DEFAULTS, {k: raw[k] for k in DEFAULTS if k in raw})


def decode(path):
    """Mono float at 16 kHz for YAMNet. A chunk recorded at another rate (8 kHz for G.711 cameras) is resampled
    here, in memory; the stored file keeps its native rate."""
    p = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", str(Y.SR), "-f", "f32le", "-"], capture_output=True)
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg failed on {path}: {p.stderr.decode()[:200]}")
    return np.frombuffer(p.stdout, dtype=np.float32)


# ---------- the frame grid (pure, tested) ----------

def plan_frames(origin_smp, n_smp):
    """Frame indexes (grid k) completing inside (origin, origin+n]: [k0, k1)."""
    k0 = 0 if origin_smp < Y.WIN else (origin_smp - Y.WIN) // Y.HOP + 1
    if origin_smp + n_smp < Y.WIN:
        return k0, k0
    k1 = (origin_smp + n_smp - Y.WIN) // Y.HOP + 1
    return k0, max(k0, k1)


def chunk_windows(tail, cur, origin_smp):
    """Yield (k, window) for the frames belonging to this chunk. `tail` is the previous chunk's audio
    (at least min(origin, WIN-1) trailing samples are used); `cur` is this chunk's audio."""
    k0, k1 = plan_frames(origin_smp, len(cur))
    t = min(origin_smp, Y.WIN - 1, len(tail))
    buf = np.concatenate([tail[len(tail) - t:], cur]) if t else cur
    base = origin_smp - t  # grid position of buf[0]
    for k in range(k0, k1):
        s = k * Y.HOP - base
        yield k, buf[s:s + Y.WIN]


def usable_tail(origin_smp, tail):
    return origin_smp == 0 or len(tail) >= min(origin_smp, Y.WIN - 1)


class Scorer:
    def __init__(self, models=None):
        self.interp, self.names, self.dog_idx = Y.load_model(models)
        self.sha = Y.model_sha256(models)
        try:
            self.embedder = V.Embedder(models)  # per-bark embeddings for the voice grouping; without it only acoustic features are stored
        except Exception as e:  # noqa: BLE001
            self.embedder = None
            print(json.dumps({"src": "worker", "msg": "embedder_unavailable", "message": str(e)[:200]}), flush=True)


def detect_in_chunk(scorer, tail, cur, origin_smp, threshold):
    """-> (segments, n_frames, n_hot). Segment times are session-grid seconds."""
    wins = list(chunk_windows(tail, cur, origin_smp))
    if not wins:
        return [], 0, 0
    ks = [k for k, _ in wins]
    sc = np.array([_score_one(scorer, w) for _, w in wins])
    dog = sc[:, scorer.dog_idx].max(axis=1)
    hot = dog >= threshold
    segs = []
    for a, b in Y.segments(hot):
        top = sc[a:b + 1].mean(axis=0).argsort()[::-1][:3]
        k_a, k_b = ks[a], ks[b]
        segs.append({"k_a": k_a, "k_b": k_b, "start_smp": k_a * Y.HOP, "end_smp": k_b * Y.HOP + Y.WIN,
                     "peak": round(float(dog[a:b + 1].max()), 4), "mean": round(float(dog[a:b + 1].mean()), 4),
                     "hot_frames": int(hot[a:b + 1].sum()), "top_classes": [scorer.names[i] for i in top]})
    return segs, len(wins), int(hot.sum())


def _score_one(scorer, w):
    inp = scorer.interp.get_input_details()[0]["index"]
    out = scorer.interp.get_output_details()[0]["index"]
    scorer.interp.set_tensor(inp, np.asarray(w, dtype=np.float32))
    scorer.interp.invoke()
    return scorer.interp.get_tensor(out)[0].copy()


# ---------- chunk processing ----------

class Worker:
    def __init__(self, conn, media_root, settings, scorer, log=None, now=lambda: int(time.time() * 1000)):
        self.conn, self.root, self.cfg, self.scorer, self.log, self.now = conn, Path(media_root), settings, scorer, log, now
        self.tails = {}  # file id -> trailing audio
        self.rates = {}  # file id -> native sample rate of the stored chunk

    def pending(self, limit=50):
        return [dict(r) for r in self.conn.execute(
            """SELECT f.* FROM files f LEFT JOIN chunk_progress p ON p.file_id = f.id
               WHERE f.kind = 'chunk_flac' AND f.deleted_ms IS NULL AND p.file_id IS NULL AND f.span_end_ms IS NOT NULL
               ORDER BY f.device_id, COALESCE(f.session_id, 0), f.chunk_index LIMIT ?""", (limit,)).fetchall()]

    def _previous(self, f):
        if f["session_id"] is None or f["chunk_index"] is None:
            return None, 0, np.zeros(0, dtype=np.float32)
        prev = self.conn.execute("""SELECT f.id, f.path, f.deleted_ms, p.session_end_smp FROM files f JOIN chunk_progress p ON p.file_id = f.id
                                    WHERE f.kind = 'chunk_flac' AND f.session_id = ? AND f.chunk_index = ?""", (f["session_id"], f["chunk_index"] - 1)).fetchone()
        if not prev or prev["session_end_smp"] is None:
            return None, 0, np.zeros(0, dtype=np.float32)
        origin = prev["session_end_smp"]
        tail = self.tails.get(prev["id"])
        if tail is None:
            p = self.root / prev["path"]
            tail = decode(p)[-(Y.WIN - 1):] if prev["deleted_ms"] is None and p.exists() else np.zeros(0, dtype=np.float32)
        if not usable_tail(origin, tail):
            return None, 0, np.zeros(0, dtype=np.float32)  # restart the grid at this chunk
        return prev["id"], origin, tail

    def process(self, f):
        path = self.root / f["path"]
        cur = decode(path)
        native = self.rates[f["id"]] = M.probe_rate(path)
        _, origin, tail = self._previous(f)
        segs, n_frames, n_hot = detect_in_chunk(self.scorer, tail, cur, origin, self.cfg["classifier"]["threshold"])
        t = min(origin, Y.WIN - 1, len(tail))
        buf = np.concatenate([tail[len(tail) - t:], cur]) if t else cur
        base = origin - t
        start_ms = f["span_start_ms"]
        src = "local" if f["source"] == "local" else "live"  # local: a camera on this network, clock is this computer's
        rows, bark_sets = [], []
        embedder = getattr(self.scorer, "embedder", None)
        for s in segs:
            seg_audio = buf[max(0, s["start_smp"] - base):max(0, s["end_smp"] - base)]
            barks = V.extract_barks(seg_audio, Y.SR, native_sr=native, embedder=embedder) if len(seg_audio) else []
            a = start_ms + (s["start_smp"] - origin) / Y.SR * 1000
            b = start_ms + (s["end_smp"] - origin) / Y.SR * 1000
            bark_sets.append((int(round(a)), barks))
            rows.append((f["device_id"], src, f["session_id"], s["start_smp"] / Y.SR, s["end_smp"] / Y.SR, int(round(a)), int(round(b)),
                         s["peak"], s["mean"], s["hot_frames"], len(barks) if len(seg_audio) else None, json.dumps(s["top_classes"]), self.scorer.sha,
                         self.cfg["classifier"]["threshold"], f["id"]))
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            old = [r[0] for r in self.conn.execute("SELECT id FROM detections WHERE chunk_file_id = ? AND source != 'ring247'", (f["id"],)).fetchall()]
            for i in range(0, len(old), 500):
                part = old[i:i + 500]
                self.conn.execute(f"DELETE FROM bark_features WHERE detection_id IN ({','.join('?' * len(part))})", part)
            self.conn.execute("DELETE FROM detections WHERE chunk_file_id = ? AND source != 'ring247'", (f["id"],))
            for row, (det_ms, barks) in zip(rows, bark_sets):
                cur_ = self.conn.execute(
                    """INSERT INTO detections (device_id, source, session_id, media_start_s, media_end_s, start_ms, end_ms, peak_score, mean_score,
                       hot_frames, barks_est, top_classes, model_sha256, threshold, chunk_file_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", row)
                V.store_barks(self.conn, cur_.lastrowid, f["device_id"], det_ms, barks, now_ms=self.now())
            self.conn.execute("INSERT INTO chunk_progress (file_id, classified_ms, frames, hot_frames, session_end_smp) VALUES (?,?,?,?,?)",
                              (f["id"], self.now(), n_frames, n_hot, origin + len(cur)))
            self.conn.execute("COMMIT")
        except BaseException:
            self.conn.execute("ROLLBACK"); raise
        self.tails[f["id"]] = cur[-(Y.WIN - 1):]
        if len(self.tails) > 20:
            self.tails.pop(next(iter(self.tails)))
        return {"file": f["id"], "frames": n_frames, "hot": n_hot, "detections": len(rows), "lag_s": round((self.now() - f["span_end_ms"]) / 1000, 1)}

    def fill_clip_barks(self, limit=2):
        """Historical: bark-count estimates for detections that came from Ring clips (an earlier phase). New data never needs this."""
        n = 0
        for r in self.conn.execute("""SELECT DISTINCT d.clip_file_id id, f.path FROM detections d JOIN files f ON f.id = d.clip_file_id
                                     WHERE d.source = 'ring247' AND d.barks_est IS NULL AND f.deleted_ms IS NULL LIMIT ?""", (limit,)).fetchall():
            p = self.root / r["path"]
            if not p.exists():
                continue
            try:
                y = decode(p)
            except Exception as e:
                self._log("clip_decode_failed", file=r["id"], message=str(e)[:200]); continue
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                for d in self.conn.execute("SELECT id, media_start_s a, media_end_s b FROM detections WHERE clip_file_id = ? AND source = 'ring247' AND barks_est IS NULL", (r["id"],)).fetchall():
                    seg = y[int(d["a"] * Y.SR):int(d["b"] * Y.SR)]
                    self.conn.execute("UPDATE detections SET barks_est = ? WHERE id = ?", (O.count_barks(seg, Y.SR, native_sr=M.probe_rate(p)) if len(seg) else 0, d["id"]))
                self.conn.execute("COMMIT")
            except BaseException:
                self.conn.execute("ROLLBACK"); raise
            n += 1
        return n

    def cycle(self):
        done = []
        for f in self.pending():
            try:
                done.append(self.process(f))
            except Exception as e:  # a bad chunk must not stop the others; record a progress row so it is not retried forever
                self._log("chunk_failed", file=f["id"], message=str(e)[:200])
                self.conn.execute("INSERT OR IGNORE INTO chunk_progress (file_id, classified_ms, frames, hot_frames, session_end_smp) VALUES (?,?,0,0,NULL)", (f["id"], self.now()))
        self.fill_clip_barks()
        self.maybe_update_voices()
        stats = E.recompute(self.conn, self.cfg, self.now())
        import render as R
        rendered = R.render_pending(self.conn, self.root, self.cfg, self.now())
        if done or stats["created"] or stats["deleted"] or rendered:
            self._log("cycle", chunks=len(done), episodes=stats, rendered=rendered, lag_s=max([d["lag_s"] for d in done], default=None))
        return done

    def maybe_update_voices(self, min_new=25, every_s=1800):
        """Group new barks into voices when enough have piled up (or half an hour has passed with some). Never fatal."""
        try:
            last = self.conn.execute("SELECT value FROM meta WHERE key = 'voice_last_run_ms'").fetchone()
            last_ms = int(last[0]) if last else 0
            new = self.conn.execute("SELECT COUNT(*) FROM bark_features WHERE voice_id IS NULL AND usable = 1 AND created_ms > ?", (last_ms,)).fetchone()[0]
            if new >= min_new or (new > 0 and self.now() - last_ms > every_s * 1000):
                st = V.update(self.conn, now_ms=self.now())
                self._log("voices", **st)
        except Exception as e:  # noqa: BLE001
            self._log("voices_failed", message=str(e)[:200])

    def _log(self, msg, **kw):
        line = json.dumps({"t": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "src": "worker", "msg": msg, **kw})
        print(line, flush=True)
        if self.log:
            self.log.write(line + "\n"); self.log.flush()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True)
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--poll", type=float, default=5.0)
    ap.add_argument("--models")
    a = ap.parse_args()
    home = Path(a.home)
    cfg = load_settings(home)
    root = Path(cfg["storage"]["media_root"]) if cfg["storage"]["media_root"] else home
    conn = D.connect(home / "db" / "rbl.sqlite")
    (home / "logs").mkdir(exist_ok=True)
    w = Worker(conn, root, cfg, Scorer(a.models), log=open(home / "logs" / "worker.jsonl", "a"))
    while True:
        done = w.cycle()
        if a.once:
            return
        if not done:
            time.sleep(a.poll)


if __name__ == "__main__":
    main()

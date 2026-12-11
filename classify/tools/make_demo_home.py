"""Build a demonstration RBL_HOME from SYNTHETIC audio, running the real pipeline (worker, episodes, excerpts, spectrograms,
bark features, voice grouping) on made-up dogs. It exists to show what a report looks like and to test the report code.
Nothing here is a recording; the config it writes says so in the report title.

  .venv/bin/python classify/tools/make_demo_home.py --home /path/to/new/demo/home [--days 27] [--seed 7] [--no-embedding]

The home must not exist yet (or be empty). The stand-in scorer treats any loud 1 s window as "dog" (a synthetic bark
does not score as a dog in YAMNet), so detection is simplified; the bark features and the YAMNet embedding of each bark
are the real code. A few non-dog noises are included and rejected, a few recent episodes are left pending."""
import argparse, json, subprocess, sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
ROOT = HERE.parents[1]
import db as D  # noqa: E402
import synth as S  # noqa: E402
import voices as V  # noqa: E402
import worker as W  # noqa: E402

TZ = ZoneInfo("America/Denver")
NAMES = {"big": "Big dog, deep bark", "small": "Small dog, high bark", "medium": "Medium dog, hoarse bark"}


class StandInScorer:
    """Loud window = bark. Embeddings from the real YAMNet when available."""
    names = ["Dog", "Speech"]; dog_idx = [0]; sha = "demo-stand-in"

    class _I:
        def get_input_details(self): return [{"index": 0}]
        def get_output_details(self): return [{"index": 1}]
        def set_tensor(self, i, w): self.w = w
        def invoke(self): pass
        def get_tensor(self, i): return np.array([[0.9 if float(np.sqrt(np.mean(self.w ** 2))) > 0.04 else 0.0, 0.1]], dtype=np.float32)
    interp = _I()

    def __init__(self, embedder):
        self.embedder = embedder


def local_ms(day, hh, mm=0, ss=0):
    d = datetime(day.year, day.month, day.day, hh, mm, ss, tzinfo=TZ)
    return int(d.astimezone(timezone.utc).timestamp() * 1000)


def plan_events(days, rng, outages):
    """-> list of (start_ms, kind, dog list). Local-time habits of three synthetic dogs, busier at weekends."""
    out = []
    for day in days:
        weekend = day.weekday() >= 5
        k = 1.35 if weekend else 1.0
        habits = [("big", 19, 23, 0.55 * k), ("big", 23, 26.5, 0.3 * k), ("small", 6, 9, 0.7), ("small", 14, 17, 0.35 * k), ("medium", 10, 21, 0.35 * k)]
        for dog, h0, h1, p in habits:
            if rng.random() < p:
                h = rng.uniform(h0, h1)
                dd = day + timedelta(days=int(h // 24)); h = h % 24
                t = local_ms(dd, int(h), int((h % 1) * 60), int(rng.integers(0, 60)))
                dogs = [dog] + ([str(rng.choice([d for d in ("big", "small", "medium") if d != dog]))] if rng.random() < 0.22 else [])
                out.append((t, "bark", dogs))
        if rng.random() < 0.12:
            out.append((local_ms(day, int(rng.integers(9, 20)), int(rng.integers(0, 60))), "slam" if rng.random() < .5 else "cough", []))
    # one very bad Saturday
    bad = next((d for d in days if d.weekday() == 5 and d.day > 5), None)
    if bad:
        for h, dogs in [(7, ["small"]), (9, ["small", "medium"]), (13, ["medium"]), (18, ["big"]), (20, ["big", "small"]), (22, ["big"])]:
            out.append((local_ms(bad, h, int(rng.integers(5, 50)), 10), "bark!", dogs))
    out.sort()
    keep, last_end = [], 0
    for t, kind, dogs in out:
        if any(a - 600_000 < t < b + 600_000 for a, b in outages):
            continue
        if t < last_end + 420_000:
            continue
        keep.append((t, kind, dogs)); last_end = t + 420_000
    return keep


def episode_audio(kind, dogs, rng, force_heavy=False):
    """-> (audio at 16 kHz, truth [(dog, start_s)]) for one episode body (about 30 s to 5 min)."""
    if kind not in ("bark", "bark!"):
        y, _ = S.scene([], 6.0, rng, noise_db=-42)
        ev = S.noise_event(rng, kind)
        y[int(2 * S.SR):int(2 * S.SR) + len(ev)] += ev
        return y, []
    parts, truth, t = [], [], 1.0
    heavy = rng.random() < 0.22 or force_heavy
    n_bursts = int(rng.integers(18, 34)) if heavy else int(rng.integers(5, 13))
    events = []
    for i in range(n_bursts):
        dog = dogs[0] if i % 3 != 2 or len(dogs) == 1 else dogs[1]
        ev = S.burst_events(dog, t, rng, level=(0.45, 0.9))
        events += ev
        t = max(e[1] for e in ev) + S.DOGS[dog]["dur"] + rng.uniform(1.5, 9)
    total = t + 1.0
    y, tr = S.scene(events, total, rng, noise_db=-42)
    return y, tr


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True)
    ap.add_argument("--days", type=int, default=27)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--no-embedding", action="store_true")
    a = ap.parse_args()
    home = Path(a.home)
    if home.exists() and any(home.iterdir()):
        sys.exit(f"{home} is not empty; choose a new folder")
    home.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(a.seed)
    last_day = datetime(2026, 11, 15).date()
    days = [last_day - timedelta(days=i) for i in range(a.days - 1, -1, -1)]
    now_ms = local_ms(last_day + timedelta(days=2), 9, 0)
    cfg_json = {"timezone": "America/Denver", "sources": [], "report": {"title": "Barking report: DEMONSTRATION WITH SYNTHETIC DATA", "location": "Demonstration only: made-up audio, not a real recording or place", "prepared_by": "demo generator"},
                "review": {"reviewer": "demo reviewer"}}
    (home / "config.json").write_text(json.dumps(cfg_json, indent=2))
    # let the Node side create the database so its migration bookkeeping is right
    subprocess.run(["node", "--input-type=module", "-e", f"import('{(ROOT / 'src/core/db.mjs').as_uri()}').then(m => {{ m.openDb({json.dumps(str(home / 'db' / 'rbl.sqlite'))}).close() }})"], check=True)
    conn = D.connect(home / "db" / "rbl.sqlite")
    (home / "logs").mkdir(exist_ok=True)
    conn.execute("INSERT INTO devices (id, source, source_device_id, name) VALUES (1, 'rtsp', 'yard', 'Demo camera')")
    conn.execute("INSERT INTO runs (id, started_ms, last_alive_ms, host, versions_json, config_json) VALUES (1, 0, 0, 'demo', '{}', '{}')")
    t0 = local_ms(days[0], 0)
    # coverage: listening except a few outages
    def at(i, h0, m0, h1, m1, why, plus=0):
        return (local_ms(days[i], h0, m0), local_ms(days[i] + timedelta(days=plus), h1, m1), why) if i < len(days) else None
    outages = [o for o in (at(3, 1, 0, 5, 30, "process_down"), at(8, 14, 10, 14, 55, "no_audio"), at(11, 0, 0, 0, 0, "process_down", plus=1), at(20, 8, 0, 20, 0, "process_down")) if o]
    spans, cur = [], t0
    for a0, b0, why in sorted(outages):
        spans.append((cur, a0, "listening", None)); spans.append((a0, b0, "not_listening", why)); cur = b0
    spans.append((cur, min(now_ms, local_ms(last_day + timedelta(days=1), 0)), "listening", None))
    for s0, s1, st, why in spans:
        conn.execute("INSERT INTO coverage_spans (device_id, start_ms, end_ms, state, reason) VALUES (1, ?, ?, ?, ?)", (s0, s1, st, why))
    plan = plan_events(days, rng, [(a0, b0) for a0, b0, _ in outages])
    print(f"{len(plan)} synthetic episodes planned over {len(days)} days", flush=True)

    root = home
    truth_all = []  # (onset_ms, dog)
    sess = 0
    for t, kind, dogs in plan:
        sess += 1
        y, truth = episode_audio(kind, dogs, rng, force_heavy=(kind == 'bark!'))
        # the episode starts at t; chunks are 60 s aligned in wall time and cover 70 s before to the end + 70 s
        w0 = (t - 70_000) // 60_000 * 60_000
        total_s = (t - w0) / 1000 + len(y) / S.SR + 75
        n_chunks = int(np.ceil(total_s / 60))
        full = np.zeros(n_chunks * 60 * S.SR, dtype=np.float32)
        bg = rng.normal(0, 10 ** (-42 / 20), len(full)).astype(np.float32)
        a0 = int((t - w0) / 1000 * S.SR)
        full[a0:a0 + len(y)] += y[:len(full) - a0]
        full += bg
        dec = S.g711_roundtrip(full, S.SR, out_sr=8000)  # camera audio as stored: 8 kHz
        conn.execute("INSERT INTO sessions (id, run_id, device_id, opened_ms) VALUES (?, 1, 1, ?)", (sess, w0))
        for i in range(n_chunks):
            seg = dec[i * 8000 * 60:(i + 1) * 8000 * 60]
            dt = datetime.fromtimestamp((w0 + i * 60_000) / 1000, timezone.utc)
            rel = Path("media") / f"{dt:%Y/%m/%d}" / "1" / str(sess) / f"chunk-{i + 1:06d}.flac"
            f = root / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            p = subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", "8000", "-ac", "1", "-i", "-", "-f", "flac", str(f)], input=seg.astype("<f4").tobytes(), capture_output=True)
            assert p.returncode == 0, p.stderr
            f.chmod(0o444)
            conn.execute("""INSERT INTO files (kind, path, sha256, bytes, created_ms, device_id, session_id, chunk_index, span_start_ms, span_end_ms, source, retention)
                            VALUES ('chunk_flac', ?, ?, ?, ?, 1, ?, ?, ?, ?, 'local', 'buffer')""",
                         (str(rel), D.sha256_file(f), f.stat().st_size, w0 + i * 60_000, sess, i + 1, w0 + i * 60_000, w0 + (i + 1) * 60_000))
        for dog, ts, te in truth:
            truth_all.append((int(t + ts * 1000), dog))
        if sess % 10 == 0:
            print(f"  audio for {sess} episodes written", flush=True)

    embedder = None if a.no_embedding else V.Embedder()
    cfg = W.load_settings(home)
    w = W.Worker(conn, root, cfg, StandInScorer(embedder), now=lambda: now_ms)
    n = 0
    while True:
        done = w.cycle()
        n += len(done)
        if not done:
            break
    print(f"classified {n} chunks", flush=True)
    st = V.update(conn, now_ms=now_ms)
    print("voices:", st, flush=True)

    # owner decisions: confirm real barking, reject the non-dog noises (judged by what the synthetic scene contained), leave the last 3 days pending
    kinds = {t: kind for t, kind, _ in plan}
    eps = [dict(r) for r in conn.execute("SELECT * FROM episodes WHERE status = 'pending_review' ORDER BY start_ms")]
    cutoff = local_ms(last_day - timedelta(days=2), 0)
    n_conf = n_rej = n_pend = 0
    for e in eps:
        if e["start_ms"] >= cutoff:
            n_pend += 1; continue
        planned = min(plan, key=lambda p: abs(p[0] + 1000 - e["start_ms"]))
        real = planned[1] in ("bark", "bark!") and abs(planned[0] - e["start_ms"]) < 60_000
        dec_ms = e["end_ms"] + 3600_000 * 5
        dec = "confirm" if real else "reject"
        conn.execute("""INSERT INTO reviews (episode_id, decision, reviewer, decided_ms, played_json, played_s, ui_version, snapshot_json) VALUES (?,?,?,?,?,?,?,?)""",
                     (e["id"], dec, "demo reviewer", dec_ms, "[]", min(30.0, e["duration_ms"] / 1000), "1", "{}"))
        conn.execute("UPDATE episodes SET status = ?, updated_ms = ? WHERE id = ?", ("confirmed" if real else "rejected", dec_ms, e["id"]))
        n_conf += real; n_rej += not real
    print(f"episodes: {n_conf} confirmed, {n_rej} rejected, {n_pend} left pending", flush=True)
    V.refresh_voices(conn, now_ms)

    # name the voices after the synthetic dog they mostly contain (the owner would do this by listening)
    truth_sorted = sorted(truth_all)
    onsets = np.array([t for t, _ in truth_sorted])
    result = {}
    for v in conn.execute("SELECT id FROM voices WHERE merged_into IS NULL").fetchall():
        votes = {}
        for r in conn.execute("SELECT onset_ms FROM bark_features WHERE voice_id = ?", (v["id"],)):
            i = int(np.argmin(np.abs(onsets - r["onset_ms"])))
            if abs(onsets[i] - r["onset_ms"]) < 250:
                votes[truth_sorted[i][1]] = votes.get(truth_sorted[i][1], 0) + 1
        if votes:
            dog = max(votes, key=votes.get)
            result[v["id"]] = (dog, votes[dog] / sum(votes.values()), sum(votes.values()))
    used = {}
    for vid, (dog, purity, n_b) in sorted(result.items(), key=lambda kv: -kv[1][2]):
        print(f"  voice {vid}: mostly {dog} ({purity:.0%} of {n_b} matched barks)")
        if purity > 0.8 and n_b >= 30:
            if dog in used:
                V.voice_merge(conn, vid, used[dog], now_ms)   # the owner merges a second group that is the same dog
                print(f"    merged voice {vid} into voice {used[dog]}")
            else:
                V.voice_rename(conn, vid, NAMES[dog], now_ms); used[dog] = vid
    print("demo home ready:", home)


if __name__ == "__main__":
    main()

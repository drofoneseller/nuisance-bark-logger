"""Voice grouping: density clustering, bark features, persistence across re-runs, owner actions. Uses synthetic dogs
(classify/synth.py) and no YAMNet model (acoustic features only), so it runs without models/."""
import json
import numpy as np
import pytest
import onsets as O
import synth as S
import voices as V
from conftest import CFG


# ---------- density clustering ----------

def blobs(rng, centers, n, sd=0.12):
    X = np.concatenate([rng.normal(c, sd, (n, len(c))) for c in centers])
    y = np.repeat(np.arange(len(centers)), n)
    return X, y


def test_density_clusters_finds_groups_without_a_count_and_leaves_scatter_unassigned():
    rng = np.random.default_rng(0)
    X, y = blobs(rng, [(0, 0, 0), (2, 0, 0), (0, 2.5, 0)], 40)
    scatter = rng.uniform(-3, 5, (12, 3))
    lab, prob = V.density_clusters(np.concatenate([X, scatter]))
    assert len(set(lab[lab >= 0])) == 3
    for c in set(lab[:120][lab[:120] >= 0]):
        truth = y[np.where(lab[:120] == c)[0]]
        assert (truth == np.bincount(truth).argmax()).mean() > 0.97
    assert (lab[:120] >= 0).mean() > 0.9
    assert (lab[120:] == -1).mean() > 0.6          # most scattered points stay unassigned
    again, _ = V.density_clusters(np.concatenate([X, scatter]))
    assert (again == lab).all()                    # deterministic


def test_a_single_dense_group_is_one_cluster_and_too_few_points_are_none():
    rng = np.random.default_rng(1)
    X = rng.normal(0, 0.2, (60, 4))
    lab, _ = V.density_clusters(X)
    assert set(lab[lab >= 0]) == {0} and (lab >= 0).mean() > 0.8
    lab, _ = V.density_clusters(X[:5])
    assert (lab == -1).all()


def test_two_means_splits_two_groups():
    rng = np.random.default_rng(2)
    X, y = blobs(rng, [(0, 0), (3, 3)], 30)
    g = V.two_means(X)
    assert (g == y.astype(bool)).all() or (g == ~y.astype(bool)).all()


# ---------- bark features ----------

@pytest.fixture(scope="module")
def scenes():
    rng = np.random.default_rng(5)
    out = []
    for r in range(8):
        for dog in ("big", "small", "medium"):
            ev = S.burst_events(dog, 1.0, rng)
            y, truth = S.scene(ev, max(t for _, t, _ in ev) + 2.0, rng)
            out.append((dog, S.g711_roundtrip(y), truth))
    return out


def test_extract_barks_matches_the_bark_counter_and_has_sane_features(scenes):
    dog, y, truth = scenes[0]
    bs = V.extract_barks(y, 16000, 8000)
    assert len(bs) == O.count_barks(y, 16000, native_sr=8000)
    assert abs(len(bs) - len(truth)) <= 1
    b = bs[1]
    assert b["feat"].shape == (V.N_FEAT,) and b["emb"] is None
    assert 0.05 < b["dur_s"] < 0.7 and b["ibi_s"] is not None and 0 < b["centroid_hz"] < 3700
    assert bs[0]["ibi_s"] is None
    big, small = V.extract_barks(scenes[0][1], 16000, 8000), V.extract_barks(scenes[1][1], 16000, 8000)
    assert np.nanmedian([b["f0_hz"] or np.nan for b in big]) < 300 < np.nanmedian([b["f0_hz"] or np.nan for b in small])


# ---------- database: grouping, re-runs, owner actions ----------

def fill(conn, scenes, start=0, base_ms=1_700_000_000_000, status="pending_review"):
    ids = []
    for i, (dog, y, truth) in enumerate(scenes[start:], start):
        t0 = base_ms + i * 120_000
        eid = conn.execute("""INSERT INTO episodes (start_ms, end_ms, duration_ms, active_ms, detections, peak_score, mean_score, night_ms, coverage_pct, sources,
                              timing_source, merge_gap_s, status, device_id, created_ms, updated_ms) VALUES (?,?,?,?,1,0.9,0.5,0,100,'local','local',60,?,1,1,1)""",
                           (t0, t0 + 20000, 20000, 20000, status)).lastrowid
        did = conn.execute("""INSERT INTO detections (device_id, source, media_start_s, media_end_s, start_ms, end_ms, peak_score, mean_score, hot_frames, model_sha256, threshold, episode_id)
                              VALUES (1,'local',0,20,?,?,0.9,0.5,10,'x',0.3,?)""", (t0, t0 + 20000, eid)).lastrowid
        bs = V.extract_barks(y, 16000, 8000)
        V.store_barks(conn, did, 1, t0, bs)
        ids.append((dog, eid, [r[0] for r in conn.execute("SELECT id FROM bark_features WHERE detection_id = ? ORDER BY id", (did,))]))
    return ids


def groups(conn):
    return {r["id"]: r["voice_id"] for r in conn.execute("SELECT id, voice_id FROM bark_features")}


def test_update_creates_voices_and_is_stable_when_rerun_with_more_data(conn, scenes):
    dog_of = {}
    for dog, _, bs in fill(conn, scenes[:12]):
        dog_of.update({b: dog for b in bs})
    st = V.update(conn)
    assert st["new_voices"] >= 3 and st["model_fitted"]
    before = groups(conn)
    assert sum(v is not None for v in before.values()) > 0.9 * len(before)
    # name one voice; add the rest of the data; re-run
    vid = next(v for v in before.values() if v)
    V.voice_rename(conn, vid, "big dog, deep bark")
    for dog, _, bs in fill(conn, scenes, start=12):
        dog_of.update({b: dog for b in bs})
    st2 = V.update(conn)
    after = groups(conn)
    assert not st2["model_fitted"]                       # the feature model is kept
    assert all(after[b] == v for b, v in before.items() if v is not None)   # nobody who was grouped moved or was renumbered
    assert conn.execute("SELECT name FROM voices WHERE id = ?", (vid,)).fetchone()[0] == "big dog, deep bark"
    # the three synthetic dogs map to (at least) three voices, and every voice is mostly one dog
    by_voice = {}
    for b, v in after.items():
        if v:
            by_voice.setdefault(v, []).append(dog_of[b])
    assert len(by_voice) >= 3
    for dogs in by_voice.values():
        assert max(dogs.count(d) for d in set(dogs)) / len(dogs) > 0.9
    again = V.update(conn)                               # a second run changes no existing assignment
    assert all(groups(conn)[k] == v for k, v in after.items() if v is not None) and again["new_voices"] == 0


def test_merge_split_rename_and_owner_barks_are_never_moved(conn, scenes):
    fill(conn, scenes)
    V.update(conn)
    vs = [r[0] for r in conn.execute("SELECT id FROM voices WHERE merged_into IS NULL ORDER BY n_barks DESC")]
    a, b = vs[0], vs[1]
    n_a = conn.execute("SELECT COUNT(*) FROM bark_features WHERE voice_id = ?", (a,)).fetchone()[0]
    n_b = conn.execute("SELECT COUNT(*) FROM bark_features WHERE voice_id = ?", (b,)).fetchone()[0]
    V.voice_rename(conn, a, "  big dog  ")
    assert V.voice_merge(conn, b, a) == n_b
    assert conn.execute("SELECT merged_into FROM voices WHERE id = ?", (b,)).fetchone()[0] == a
    assert conn.execute("SELECT COUNT(*) FROM bark_features WHERE voice_id = ?", (a,)).fetchone()[0] == n_a + n_b
    assert conn.execute("SELECT name FROM voices WHERE id = ?", (a,)).fetchone()[0] == "big dog"
    new = V.voice_split(conn, a)                                  # automatic split in two
    assert new not in (a, b) and conn.execute("SELECT COUNT(*) FROM bark_features WHERE voice_id = ?", (new,)).fetchone()[0] > 0
    mv = [r[0] for r in conn.execute("SELECT id FROM bark_features WHERE voice_id = ? LIMIT 3", (a,))]
    new2 = V.voice_split(conn, a, mv)                             # by selection
    assert sorted(r[0] for r in conn.execute("SELECT id FROM bark_features WHERE voice_id = ?", (new2,))) == sorted(mv)
    before = groups(conn)
    V.update(conn)
    assert all(groups(conn)[k] == v for k, v in before.items() if v is not None)   # owner-assigned barks stay
    assert {r[0] for r in conn.execute("SELECT DISTINCT voice_source FROM bark_features WHERE voice_id IS NOT NULL")} <= {"auto", "owner"}
    with pytest.raises(ValueError):
        V.voice_merge(conn, a, a)
    ev = [r[0] for r in conn.execute("SELECT action FROM voice_events ORDER BY id")]
    assert ev == ["rename", "merge", "split", "split"]
    new_id = conn.execute("INSERT INTO voices (created_ms, updated_ms) VALUES (1, 1)").lastrowid
    assert new_id > max(a, b, new, new2)                          # ids only grow


def test_barks_of_rejected_episodes_are_not_grouped(conn, scenes):
    ids = fill(conn, scenes[:9])
    for _, eid, _ in ids[:3]:
        conn.execute("UPDATE episodes SET status = 'rejected' WHERE id = ?", (eid,))
    V.update(conn)
    rej = [b for _, _, bs in ids[:3] for b in bs]
    assert all(conn.execute("SELECT voice_id FROM bark_features WHERE id = ?", (b,)).fetchone()[0] is None for b in rej)
    assert conn.execute("SELECT SUM(n_barks) FROM voices").fetchone()[0] <= sum(len(bs) for _, _, bs in ids[3:])


def test_cli_runs_isolated_like_the_supervisor_runs_it(tmp_path, scenes):
    """The Node side starts `python -I classify/voices.py --home H run|list|split-auto`: -I drops the script folder from
    sys.path, so the module must add it itself."""
    import subprocess, sys
    from pathlib import Path
    import db as D
    from conftest import ROOT, make_db
    (tmp_path / "db").mkdir()
    conn = make_db(tmp_path / "db" / "rbl.sqlite")
    fill(conn, scenes)
    conn.close()
    cmd = [sys.executable, "-I", str(ROOT / "classify" / "voices.py"), "--home", str(tmp_path)]
    out = subprocess.run(cmd + ["run"], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    assert json.loads(out.stdout.strip().splitlines()[-1])["new_voices"] >= 3
    lst = subprocess.run(cmd + ["list"], capture_output=True, text=True)
    assert lst.returncode == 0 and "n_barks" in lst.stdout
    vid = int(lst.stdout.split("'id': ")[1].split(",")[0])
    sp = subprocess.run(cmd + ["split-auto", "--voice", str(vid)], capture_output=True, text=True)
    assert sp.returncode == 0, sp.stderr
    assert "new_voice" in sp.stdout
    bad = subprocess.run(cmd + ["split-auto", "--voice", "999"], capture_output=True, text=True)
    assert bad.returncode != 0 and "no such voice" in bad.stderr

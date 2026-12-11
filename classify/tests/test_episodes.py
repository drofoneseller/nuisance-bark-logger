import json
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
import pytest
import episodes as E
from conftest import CFG

S = 1000


def det(i, a, b, peak=0.8, src="live", clip=None, mean=0.6, hot=3, barks=2):
    return {"id": i, "source": src, "start_ms": int(a * S), "end_ms": int(b * S), "peak_score": peak, "mean_score": mean,
            "hot_frames": hot, "barks_est": barks, "clip_file_id": clip, "episode_id": None}


def span(a, b, state="listening", reason=None):
    return {"start_ms": int(a * S), "end_ms": int(b * S), "state": state, "reason": reason, "verified": 1}


def build(dets, spans=None, wins=None, now=10_000, horizon=10_000):
    return E.build_episodes(dets, spans or [], wins or {}, CFG, int(now * S), int(horizon * S))


def test_merge_at_59_9_and_split_at_60_1():
    assert len(build([det(1, 0, 10), det(2, 69.9, 80)])) == 1      # pause 59.9 s
    assert len(build([det(1, 0, 10), det(2, 70.1, 80)])) == 2      # pause 60.1 s
    assert len(build([det(1, 0, 10), det(2, 70.0, 80)])) == 1      # exactly 60 s merges


def test_bridges_a_45s_gap_and_splits_a_75s_gap_with_flags():
    sp = [span(0, 10), span(10, 55, "not_listening", "ring_drop"), span(55, 200)]
    eps = build([det(1, 0, 10), det(2, 55, 70)], sp)
    assert len(eps) == 1 and eps[0]["bridged_gap_ms"] == 45 * S
    assert not eps[0]["flags"]["starts_at_gap"] and not eps[0]["flags"]["ends_at_gap"]
    assert eps[0]["coverage_pct"] == pytest.approx(100 * 25 / 70, abs=0.01)

    sp = [span(0, 10), span(10, 85, "not_listening", "ring_drop"), span(85, 300)]
    eps = build([det(1, 0, 10), det(2, 85, 100)], sp)
    assert len(eps) == 2
    assert eps[0]["flags"]["ends_at_gap"] and not eps[0]["flags"]["starts_at_gap"]
    assert eps[1]["flags"]["starts_at_gap"] and not eps[1]["flags"]["ends_at_gap"]
    assert eps[0]["status"] == "pending_review"   # a long gap ended it


def test_two_sources_merge_on_one_timeline():
    wins = {}
    eps = build([det(1, 0, 10, src="live"), det(2, 40, 50, src="live"), det(3, 200, 210, src="live")])
    assert len(eps) == 2
    # A ring247 detection between them joins everything into one episode (no clip window involved).
    eps = build([det(1, 0, 10), det(3, 100, 110), det(2, 55, 70, src="ring247", clip=7)])
    assert len(eps) == 1 and eps[0]["sources"] == "live+ring247" and eps[0]["timing_source"] == "mixed"


def test_clip_detections_replace_live_ones_inside_the_clip_window():
    wins = {7: (100 * S, 280 * S)}
    live = [det(1, 120, 130), det(2, 150, 160)]
    clip = [det(3, 122.5, 131, src="ring247", clip=7)]
    eps = build(live + clip, wins=wins)
    assert len(eps) == 1
    e = eps[0]
    assert e["timing_source"] == "ring247" and e["sources"] == "ring247"
    assert e["start_ms"] == 122_500 and e["end_ms"] == 131_000 and e["detection_ids"] == [3]
    assert not e["flags"]["timing_approximate"]
    # A live detection outside the window stays and the episode is labelled mixed.
    eps = build(live + clip + [det(4, 285, 290)], wins=wins)
    assert len(eps) == 2 and eps[1]["timing_source"] == "live" and eps[1]["flags"]["timing_approximate"]


def test_overlapping_clips_count_a_bark_once():
    wins = {7: (100 * S, 200 * S), 8: (150 * S, 250 * S)}
    d = [det(1, 160, 165, src="ring247", clip=7), det(2, 160.2, 165.1, src="ring247", clip=8), det(3, 210, 215, src="ring247", clip=8)]
    ids = [i for e in build(d, wins=wins) for i in e["detection_ids"]]
    assert ids == [1, 3]


def test_lifecycle_open_then_pending_by_listening_time():
    sp = [span(0, 200)]
    assert build([det(1, 100, 110)], sp, horizon=160)[0]["status"] == "open"          # 50 s of quiet so far
    assert build([det(1, 100, 110)], sp, horizon=170)[0]["status"] == "pending_review"  # 60 s of quiet
    # Quiet time that was not listened to does not close an episode that has no long gap.
    sp = [span(0, 120), span(120, 150, "not_listening", "ring_drop"), span(150, 200)]
    assert build([det(1, 100, 110)], sp, horizon=190)[0]["status"] == "open"           # 10 + 40 s listened


def test_low_confidence_flag_below_review_min_peak():
    assert build([det(1, 0, 5, peak=0.45)])[0]["flags"]["low_confidence"] is True
    assert build([det(1, 0, 5, peak=0.5)])[0]["flags"]["low_confidence"] is False


def test_fields_active_time_and_bark_total():
    e = build([det(1, 0, 10, barks=4), det(2, 5, 12, barks=3), det(3, 40, 45, barks=None)])[0]
    assert e["active_ms"] == 17_000 and e["duration_ms"] == 45_000 and e["detections"] == 3 and e["barks_est"] == 7


def ms(y, mo, d, h, mi, tz="America/Denver"):
    return int(datetime(y, mo, d, h, mi, tzinfo=ZoneInfo(tz)).astimezone(timezone.utc).timestamp() * 1000)


HOUR = 3_600_000


@pytest.mark.parametrize("a,b,expect", [
    (ms(2026, 6, 10, 21, 0), ms(2026, 6, 10, 22, 30), 0.5 * HOUR),          # crosses 22:00
    (ms(2026, 6, 10, 23, 30), ms(2026, 6, 11, 0, 30), 1.0 * HOUR),          # across midnight
    (ms(2026, 6, 11, 6, 30), ms(2026, 6, 11, 7, 30), 0.5 * HOUR),           # crosses 07:00
    (ms(2026, 6, 11, 9, 0), ms(2026, 6, 11, 18, 0), 0),                     # day
    (ms(2026, 6, 10, 20, 0), ms(2026, 6, 11, 8, 0), 9 * HOUR),              # whole night
    # Spring forward 2026-03-08 02:00 -> 03:00: the night 22:00..07:00 is only 8 real hours.
    (ms(2026, 3, 7, 21, 0), ms(2026, 3, 8, 8, 0), 8 * HOUR),
    # Fall back 2026-11-01 02:00 -> 01:00: the night is 10 real hours.
    (ms(2026, 10, 31, 21, 0), ms(2026, 11, 1, 8, 0), 10 * HOUR),
])
def test_night_ms(a, b, expect):
    assert E.night_ms(a, b, "America/Denver") == expect


def test_coverage_pct_inside_an_episode_with_a_gap():
    sp = [span(0, 20), span(20, 50, "not_listening", "ring_drop"), span(50, 100)]
    e = build([det(1, 10, 15), det(2, 55, 80)], sp)
    assert len(e) == 1  # 40 s pause bridged
    assert e[0]["coverage_pct"] == pytest.approx(100 * (10 + 30) / 70, abs=0.01) and e[0]["bridged_gap_ms"] == 30 * S


# ---------- database behaviour ----------

def insert_det(conn, a, b, peak=0.8, src="live", clip_file=None):
    cur = conn.execute("""INSERT INTO detections (device_id, source, clip_file_id, media_start_s, media_end_s, start_ms, end_ms, peak_score, mean_score,
                          hot_frames, model_sha256, threshold) VALUES (1, ?, ?, 0, 1, ?, ?, ?, 0.5, 2, 'x', 0.3)""", (src, clip_file, int(a * S), int(b * S), peak))
    return cur.lastrowid


def test_reviewed_episode_is_frozen_and_later_detection_makes_an_adjacent_one(conn):
    conn.execute("INSERT INTO coverage_spans (device_id, start_ms, end_ms, state) VALUES (1, 0, 1000000, 'listening')")
    insert_det(conn, 0, 10); insert_det(conn, 20, 30)
    E.recompute(conn, CFG, now_ms=900_000_000)
    ep = conn.execute("SELECT * FROM episodes").fetchone()
    assert ep["status"] == "pending_review" and ep["detections"] == 2 and ep["device_id"] == 1
    conn.execute("UPDATE episodes SET status = 'confirmed' WHERE id = ?", (ep["id"],))
    insert_det(conn, 60, 70)   # within the merge gap of the frozen episode (backfill-like)
    E.recompute(conn, CFG, now_ms=900_000_000)
    eps = [dict(r) for r in conn.execute("SELECT * FROM episodes ORDER BY id")]
    assert len(eps) == 2
    assert eps[0]["status"] == "confirmed" and eps[0]["end_ms"] == 30_000 and eps[0]["detections"] == 2
    assert json.loads(eps[1]["flags"])["adjacent_to"] == eps[0]["id"] and eps[1]["start_ms"] == 60_000


def test_recompute_keeps_ids_and_removes_stale_episodes(conn):
    conn.execute("INSERT INTO coverage_spans (device_id, start_ms, end_ms, state) VALUES (1, 0, 1000000, 'listening')")
    insert_det(conn, 0, 10)
    E.recompute(conn, CFG, now_ms=500_000_000)
    first = conn.execute("SELECT id FROM episodes").fetchone()["id"]
    insert_det(conn, 40, 50)
    E.recompute(conn, CFG, now_ms=500_000_000)
    rows = conn.execute("SELECT id, detections, end_ms FROM episodes").fetchall()
    assert [(r["id"], r["detections"], r["end_ms"]) for r in rows] == [(first, 2, 50_000)]
    E.recompute(conn, CFG, now_ms=500_000_000)   # idempotent
    assert conn.execute("SELECT COUNT(*) c FROM episodes").fetchone()["c"] == 1


def test_weak_low_confidence_blips_are_not_episodes():
    cfg = {**CFG, "episodes": {**CFG["episodes"], "min_hot_frames": 3}}
    mk = lambda dets: E.build_episodes(dets, [], {}, cfg, 10_000 * S, 10_000 * S)
    low = CFG["classifier"]["review_min_peak"] - 0.1
    assert mk([det(1, 0, 1, peak=low, hot=1)]) == []                               # one weak frame: dropped
    assert mk([det(1, 0, 1, peak=low, hot=2)]) == []                               # two weak frames: dropped
    assert len(mk([det(1, 0, 2, peak=low, hot=3)])) == 1                           # three weak frames: kept, low confidence
    assert len(mk([det(1, 0, 1, peak=low, hot=1), det(2, 5, 6, peak=low, hot=2)])) == 1   # weak hits that add up: kept
    eps = mk([det(1, 0, 1, peak=0.9, hot=1)])                                      # one confident frame: kept
    assert len(eps) == 1 and not eps[0]["flags"]["low_confidence"]
    # a weak blip next to real barking joins that episode; a weak blip far away is dropped
    eps = mk([det(1, 0, 1, peak=low, hot=1), det(2, 20, 30, peak=0.9, hot=6), det(3, 500, 501, peak=low, hot=1)])
    assert len(eps) == 1 and eps[0]["detection_ids"] == [1, 2]

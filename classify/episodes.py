"""Episodes (DESIGN 7.2, 7.3, 7.5 as amended by BUILD_PLAN Revision 2).

An episode is a maximal run of detections, on one device's merged timeline, in which each detection
starts no more than merge_gap_s after the previous one ends. Revision 2: where a Ring clip has been
scanned, its detections (source ring247) replace the live detections inside the clip's window, so the
reported start, end and bark segments come from the clip (timing_source 'ring247'); elsewhere the
live detections stay and the episode is labelled approximate. Detections from a local camera (source 'local',
files recorded by this computer from a camera on its network) carry timing_source 'local': exact to the chunk
clock of this computer, not flagged approximate.

Pure functions first (table-tested), then recompute() which applies them to the database."""
import json, time
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

FROZEN = ("confirmed", "rejected", "unsure")


# ---------- pure helpers ----------

def union_ms(intervals):
    """Total length of the union of [(start, end), ...]."""
    total, cur_s, cur_e = 0, None, None
    for s, e in sorted(intervals):
        if e <= s:
            continue
        if cur_e is None or s > cur_e:
            if cur_e is not None:
                total += cur_e - cur_s
            cur_s, cur_e = s, e
        else:
            cur_e = max(cur_e, e)
    if cur_e is not None:
        total += cur_e - cur_s
    return total


def merge_intervals(intervals):
    out = []
    for s, e in sorted(intervals):
        if e <= s:
            continue
        if out and s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return [tuple(x) for x in out]


def overlap_ms(a0, a1, b0, b1):
    return max(0, min(a1, b1) - max(a0, b0))


def night_ms(start_ms, end_ms, tz, night_start="22:00", night_end="07:00"):
    """Milliseconds of [start, end] that fall inside the local night window (which crosses midnight).
    Windows are built from local wall-clock times, so a DST change shortens or lengthens them correctly."""
    zone = ZoneInfo(tz)
    sh, sm = map(int, night_start.split(":")); eh, em = map(int, night_end.split(":"))
    d0 = datetime.fromtimestamp(start_ms / 1000, zone).date() - timedelta(days=1)
    d1 = datetime.fromtimestamp(end_ms / 1000, zone).date() + timedelta(days=1)
    total, d = 0, d0
    while d <= d1:
        if (eh, em) <= (sh, sm):  # crosses midnight: evening of d to morning of d+1
            w0 = datetime(d.year, d.month, d.day, sh, sm, tzinfo=zone)
            nd = d + timedelta(days=1)
            w1 = datetime(nd.year, nd.month, nd.day, eh, em, tzinfo=zone)
        else:
            w0 = datetime(d.year, d.month, d.day, sh, sm, tzinfo=zone)
            w1 = datetime(d.year, d.month, d.day, eh, em, tzinfo=zone)
        total += overlap_ms(start_ms, end_ms, int(w0.astimezone(timezone.utc).timestamp() * 1000),
                            int(w1.astimezone(timezone.utc).timestamp() * 1000))
        d += timedelta(days=1)
    return total


def listening_ms(spans, a, b):
    """Time in [a, b] covered by listening or silent spans."""
    iv = [(max(s["start_ms"], a), min(s["end_ms"], b)) for s in spans if s["state"] in ("listening", "silent")]
    return union_ms([(x, y) for x, y in iv if y > x])


# ---------- timeline selection (Revision 2) ----------

def effective_detections(dets, clip_windows):
    """dets: dicts with id, source, start_ms, end_ms, clip_file_id. clip_windows: {clip_file_id: (start_ms, end_ms)}.
    Inside any scanned clip window the clip's detections are authoritative: live detections whose midpoint
    falls in a window are superseded, and a ring247 detection is dropped when its midpoint also lies in the
    window of an earlier clip (the same bark seen in two overlapping clips is counted once)."""
    wins = sorted(clip_windows.items())
    out = []
    for d in dets:
        mid = (d["start_ms"] + d["end_ms"]) / 2
        if d["source"] == "ring247":
            if any(fid < d["clip_file_id"] and w0 <= mid <= w1 for fid, (w0, w1) in wins):
                continue
            out.append(d)
        elif not any(w0 <= mid <= w1 for _, (w0, w1) in wins):
            out.append(d)
    return out


def cluster(dets, merge_gap_ms):
    """Group detections (any order) into runs; a gap is next.start - latest end so far."""
    groups, cur, cur_end = [], [], None
    for d in sorted(dets, key=lambda d: (d["start_ms"], d["end_ms"])):
        if cur and d["start_ms"] - cur_end > merge_gap_ms:
            groups.append(cur); cur, cur_end = [], None
        cur.append(d)
        cur_end = d["end_ms"] if cur_end is None else max(cur_end, d["end_ms"])
    if cur:
        groups.append(cur)
    return groups


def summarize_group(group, spans, clip_windows, cfg, now_ms, horizon_ms):
    """One episode dict from a group of detections. spans: this device's coverage spans (dicts)."""
    merge_ms = int(cfg["episodes"]["merge_gap_s"] * 1000)
    start = min(d["start_ms"] for d in group)
    end = max(d["end_ms"] for d in group)
    dur = max(end - start, 1)
    active = union_ms([(d["start_ms"], d["end_ms"]) for d in group])
    hot = sum(max(d.get("hot_frames") or 1, 1) for d in group)
    mean = sum(d["mean_score"] * max(d.get("hot_frames") or 1, 1) for d in group) / hot
    barks = [d["barks_est"] for d in group if d.get("barks_est") is not None]
    srcs = {d["source"] for d in group}
    timing = next(iter(srcs)) if len(srcs) == 1 else "mixed"  # live | local | ring247 (both of the latter are exact; live is approximate)

    # Coverage inside [start, end]: listening or silent spans plus any scanned Ring clip window.
    cov = [(max(s["start_ms"], start), min(s["end_ms"], end)) for s in spans if s["state"] in ("listening", "silent")]
    cov += [(max(w0, start), min(w1, end)) for w0, w1 in clip_windows.values()]
    covered = union_ms([(a, b) for a, b in cov if b > a])
    coverage_pct = 100.0 if not spans and not clip_windows else round(100.0 * min(covered, dur) / dur, 2)
    bridged = max(0, dur - covered) if (spans or clip_windows) else 0

    long_gaps = [s for s in spans if s["state"] == "not_listening" and s["end_ms"] - s["start_ms"] > merge_ms]
    flags = {
        "starts_at_gap": any(s["start_ms"] < start and s["end_ms"] >= start - merge_ms for s in long_gaps),
        "ends_at_gap": any(s["end_ms"] > end and s["start_ms"] <= end + merge_ms for s in long_gaps),
        "low_confidence": max(d["peak_score"] for d in group) < cfg["classifier"]["review_min_peak"],
        "timing_approximate": timing not in ("ring247", "local"),
    }

    # Lifecycle: pending_review once merge_gap_s of listening time has passed with no detection, or a long
    # gap ended it (evidence only up to the horizon: what has been listened to and classified).
    h = min(horizon_ms, now_ms)
    after = listening_ms(spans, end, h) if h > end else 0
    gap_after = any(min(s["end_ms"], h) - max(s["start_ms"], end) >= merge_ms for s in spans if s["state"] == "not_listening" and s["end_ms"] > end and s["start_ms"] < h)
    status = "pending_review" if (after >= merge_ms or gap_after) else "open"
    return {
        "start_ms": start, "end_ms": end, "duration_ms": end - start, "active_ms": active, "detections": len(group),
        "barks_est": sum(barks) if barks else None, "peak_score": max(d["peak_score"] for d in group),
        "mean_score": round(mean, 4), "night_ms": night_ms(start, end, cfg["timezone"], cfg["night"]["start"], cfg["night"]["end"]),
        "bridged_gap_ms": bridged, "coverage_pct": coverage_pct,
        "sources": "+".join(sorted(srcs)),
        "timing_source": timing, "flags": flags, "merge_gap_s": cfg["episodes"]["merge_gap_s"], "status": status,
        "detection_ids": [d["id"] for d in group], "hot_frames": hot,
    }


def build_episodes(dets, spans, clip_windows, cfg, now_ms, horizon_ms):
    """dets -> list of episode dicts for one device (frozen episodes are handled by the caller)."""
    eff = effective_detections(dets, clip_windows)
    merge_ms = int(cfg["episodes"]["merge_gap_s"] * 1000)
    eps = [summarize_group(g, spans, clip_windows, cfg, now_ms, horizon_ms) for g in cluster(eff, merge_ms)]
    # A group that never scored confidently and has only a frame or two over the threshold is not an episode:
    # wind and birds produce such blips all day. Its detections stay recorded (episode_id NULL) and join a later
    # group if more barking follows within the merge gap.
    min_hot = int(cfg["episodes"].get("min_hot_frames", 1))
    return [e for e in eps if not (e["flags"]["low_confidence"] and e["hot_frames"] < min_hot)]


# ---------- database ----------

def _rows(conn, sql, *a):
    return [dict(r) for r in conn.execute(sql, a).fetchall()]


def horizon_for(conn, device_id, now_ms):
    """How far we can say anything: the last coverage heartbeat, but not past the first closed chunk the
    worker has not classified yet."""
    r = conn.execute("SELECT MAX(end_ms) m FROM coverage_spans WHERE device_id = ?", (device_id,)).fetchone()
    cov = r["m"] if r["m"] is not None else now_ms
    u = conn.execute("""SELECT MIN(f.span_start_ms) m FROM files f LEFT JOIN chunk_progress p ON p.file_id = f.id
                        WHERE f.kind = 'chunk_flac' AND f.device_id = ? AND f.deleted_ms IS NULL AND p.file_id IS NULL
                          AND f.span_end_ms IS NOT NULL""", (device_id,)).fetchone()
    return min(cov, u["m"]) if u["m"] is not None else cov


def clip_windows_for(conn, device_id):
    rows = conn.execute("""SELECT f.id, f.span_start_ms s, f.span_end_ms e, c.audio_s a FROM files f JOIN clip_scans c ON c.file_id = f.id
                           WHERE f.kind = 'ring_clip' AND f.device_id = ? AND f.deleted_ms IS NULL""", (device_id,)).fetchall()
    # The window is what the clip really holds: from the requested start for audio_s seconds.
    return {r["id"]: (r["s"], int(r["s"] + r["a"] * 1000)) for r in rows}


def recompute(conn, cfg, now_ms=None):
    """Rebuild all non-frozen episodes from the detections not held by a frozen episode. Returns counts."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    merge_ms = int(cfg["episodes"]["merge_gap_s"] * 1000)
    stats = {"created": 0, "updated": 0, "deleted": 0}
    conn.execute("BEGIN IMMEDIATE")
    try:
        for dev in [r["id"] for r in conn.execute("SELECT id FROM devices").fetchall()]:
            frozen = _rows(conn, "SELECT id, start_ms, end_ms FROM episodes WHERE device_id = ? AND status IN ('confirmed','rejected','unsure')", dev)
            live_eps = {r["id"]: r for r in _rows(conn, "SELECT * FROM episodes WHERE device_id = ? AND status IN ('open','pending_review')", dev)}
            dets = _rows(conn, """SELECT id, source, start_ms, end_ms, peak_score, mean_score, hot_frames, barks_est, clip_file_id, episode_id
                                  FROM detections WHERE device_id = ? AND (episode_id IS NULL OR episode_id IN
                                  (SELECT id FROM episodes WHERE status IN ('open','pending_review')))""", dev)
            if not dets and not live_eps:
                continue
            spans = _rows(conn, "SELECT * FROM coverage_spans WHERE device_id = ? ORDER BY start_ms", dev)
            wins = clip_windows_for(conn, dev)
            eff_ids = None
            eps = build_episodes(dets, spans, wins, cfg, now_ms, horizon_for(conn, dev, now_ms))
            by_det = {d["id"]: d for d in dets}
            used = set()
            for ep in eps:
                old_ids = sorted({by_det[i]["episode_id"] for i in ep["detection_ids"] if by_det[i]["episode_id"] in live_eps} - used)
                adj = [f["id"] for f in frozen if f["start_ms"] <= ep["end_ms"] + merge_ms and f["end_ms"] >= ep["start_ms"] - merge_ms]
                if adj:
                    ep["flags"]["adjacent_to"] = adj[0]
                cols = (ep["start_ms"], ep["end_ms"], ep["duration_ms"], ep["active_ms"], ep["detections"], ep["barks_est"], ep["peak_score"],
                        ep["mean_score"], ep["night_ms"], ep["bridged_gap_ms"], ep["coverage_pct"], ep["sources"], ep["timing_source"],
                        json.dumps(ep["flags"]), ep["merge_gap_s"], ep["status"])
                if old_ids:
                    eid = old_ids[0]; used.add(eid)
                    conn.execute("""UPDATE episodes SET start_ms=?, end_ms=?, duration_ms=?, active_ms=?, detections=?, barks_est=?, peak_score=?, mean_score=?,
                                    night_ms=?, bridged_gap_ms=?, coverage_pct=?, sources=?, timing_source=?, flags=?, merge_gap_s=?, status=?, updated_ms=?
                                    WHERE id=?""", cols + (now_ms, eid))
                    stats["updated"] += 1
                else:
                    cur = conn.execute("""INSERT INTO episodes (start_ms, end_ms, duration_ms, active_ms, detections, barks_est, peak_score, mean_score,
                                          night_ms, bridged_gap_ms, coverage_pct, sources, timing_source, flags, merge_gap_s, status, device_id, ring_clip_status, created_ms, updated_ms)
                                          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                                       cols + (dev, "fetched" if ep["timing_source"] in ("ring247", "mixed") else "not_applicable", now_ms, now_ms))
                    eid = cur.lastrowid; used.add(eid); stats["created"] += 1
                if old_ids:
                    conn.execute("UPDATE episodes SET ring_clip_status = ? WHERE id = ?", ("fetched" if ep["timing_source"] in ("ring247", "mixed") else "not_applicable", eid))
                ids = ep["detection_ids"]
                for i in range(0, len(ids), 500):
                    part = ids[i:i + 500]
                    conn.execute(f"UPDATE detections SET episode_id = ? WHERE id IN ({','.join('?' * len(part))})", [eid] + part)
            assigned = {i for ep in eps for i in ep["detection_ids"]}
            lost = [d["id"] for d in dets if d["id"] not in assigned and d["episode_id"] is not None]
            for i in range(0, len(lost), 500):
                part = lost[i:i + 500]
                conn.execute(f"UPDATE detections SET episode_id = NULL WHERE id IN ({','.join('?' * len(part))})", part)
            for eid in set(live_eps) - used:
                conn.execute("DELETE FROM episodes WHERE id = ?", (eid,)); stats["deleted"] += 1
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK"); raise
    return stats

"""Per-dog grouping ("voices"): an assisted grouping of barks by sound similarity. It does not identify a dog.

Pipeline
  1. extract_barks(): for each bark peak found by onsets.bark_peaks() inside a detection segment, measure the bark
     (extent, fundamental frequency, spectral centroid and rolloff, flatness, a 12-coefficient cepstrum of the
     0 to ~3.6 kHz spectrum, duration, interval to the previous bark) and, when an embedder is given, a YAMNet
     embedding (1024 numbers) of the bark alone. The worker stores one `bark_features` row per bark.
  2. update(): groups barks into voices. A fixed feature model (robust scaling plus a small PCA of the embeddings)
     is fitted once and stored in `meta`, so a bark's position never moves as data grows. Barks already in a voice
     stay in it. Unassigned barks are first matched to an existing voice (close enough, and clearly closer to it than
     to any other); the rest are searched for new dense groups with a small HDBSCAN-style density method that needs no
     number of dogs and leaves sparse barks unassigned. Voice ids are never reused or renumbered.
  3. Owner actions (rename, merge, split off) are in the `voice_*` functions; owner-assigned barks are never touched
     by update().

Nothing here is random: the method is deterministic for the same data (the task's "fixed seeds" are therefore moot).
numpy only; no scikit-learn, no scipy."""
import json, sys, time
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I does not add the script's folder
import onsets as O  # noqa: E402

FEATURE_VERSION = 1
EMB_DIM = 1024
N_MEL, N_CEP = 20, 12
ACOUSTIC = ["log_f0", "f0_conf", "log_centroid", "log_rolloff", "log_flatness", "log_dur", "log_ibi"]
N_ACOUSTIC = len(ACOUSTIC)
N_FEAT = N_ACOUSTIC + N_CEP
EMB_PCA = 8
GROUP_WEIGHTS = {"acoustic": 1.0, "cepstrum": 1.0, "embedding": 1.0}
MIN_SNR_DB = 9.0
MIN_DUR_S = 0.04
MODEL_KEY = "voice_model_v1"
DEFAULTS = {"min_cluster_size": 8, "min_samples": 5, "min_prob": 0.25, "match_scale": 1.35, "match_margin": 0.8,
            "sample_cap": 3000, "radius_q": 90}


# ---------------------------------------------------------------- bark extraction

def _extent(env, med, peak, step=O.STEP_S):
    """First and last 10 ms step of the bark around a peak: until the envelope is 15 dB under the peak, or less than
    3 dB over its running median, or the next bark's valley. Left at most 0.15 s, right at most 0.6 s."""
    lim = max(env[peak] - 15.0, float(med[peak]) + 3.0)
    a = peak
    while a > 0 and peak - a < int(0.15 / step) and env[a - 1] >= lim:
        a -= 1
    b = peak
    while b < len(env) - 1 and b - peak < int(0.6 / step) and env[b + 1] >= lim:
        b += 1
    return a, b


def _mel_filters(sr, nfft, lo, hi, n):
    def mel(f): return 2595 * np.log10(1 + f / 700.0)
    def inv(m): return 700 * (10 ** (m / 2595.0) - 1)
    pts = inv(np.linspace(mel(lo), mel(hi), n + 2))
    freqs = np.fft.rfftfreq(nfft, 1.0 / sr)
    fb = np.zeros((n, len(freqs)))
    for i in range(n):
        l, c, r = pts[i], pts[i + 1], pts[i + 2]
        fb[i] = np.clip(np.minimum((freqs - l) / (c - l), (r - freqs) / (r - c)), 0, None)
    return fb


def _dct_matrix(n_in, n_out):
    k = np.arange(1, n_out + 1)[:, None]
    n = np.arange(n_in)[None, :]
    return np.cos(np.pi * k * (n + 0.5) / n_in) * np.sqrt(2.0 / n_in)


_FB_CACHE = {}


def _f0(x, sr):
    """Fundamental frequency by normalised autocorrelation of the loudest 64 ms: (Hz or nan, strength 0..1)."""
    n = int(0.064 * sr)
    if len(x) < n:
        x = np.pad(x, (0, n - len(x)))
    # loudest 64 ms
    e = np.convolve(x * x, np.ones(n), "valid")
    s = int(np.argmax(e))
    seg = x[s:s + n] - np.mean(x[s:s + n])
    seg = seg * np.hanning(len(seg))
    if np.sum(seg * seg) < 1e-12:
        return float("nan"), 0.0
    nf = 1 << (2 * len(seg) - 1).bit_length()
    sp = np.fft.rfft(seg, nf)
    ac = np.fft.irfft(sp * np.conj(sp))[:len(seg)]
    ac = ac / ac[0]
    lo, hi = int(sr / 1200), min(int(sr / 70), len(ac) - 2)
    if hi <= lo + 2:
        return float("nan"), 0.0
    k = lo + int(np.argmax(ac[lo:hi]))
    k = max(1, min(k, len(ac) - 2))
    a, b, c = ac[k - 1], ac[k], ac[k + 1]
    den = a - 2 * b + c
    off = 0.5 * (a - c) / den if abs(den) > 1e-12 else 0.0
    conf = float(max(0.0, min(1.0, b)))
    return (sr / (k + off), conf) if conf >= 0.3 else (float("nan"), conf)


def acoustic_features(x, sr, native_sr, dur_s, ibi_s):
    """float32 vector [N_FEAT]: ACOUSTIC (log scale where it helps) then N_CEP cepstral coefficients; nan when unknown.
    Also returns the plain values for display: f0 (Hz), centroid (Hz), rolloff (Hz)."""
    top = O.band_top(sr, native_sr)
    f0, conf = _f0(x, sr)
    nfft = 512
    hop = 128
    if len(x) < nfft:
        x = np.pad(x, (0, nfft - len(x)))
    idx = np.arange(nfft)[None, :] + hop * np.arange(1 + (len(x) - nfft) // hop)[:, None]
    P = (np.abs(np.fft.rfft(x[idx] * np.hanning(nfft)[None, :], axis=1)) ** 2).mean(axis=0)
    freqs = np.fft.rfftfreq(nfft, 1.0 / sr)
    band = (freqs >= 100) & (freqs <= top)
    Pb, fb_ = P[band] + 1e-12, freqs[band]
    centroid = float((fb_ * Pb).sum() / Pb.sum())
    cum = np.cumsum(Pb) / Pb.sum()
    rolloff = float(fb_[int(np.searchsorted(cum, 0.85))])
    flat = float(np.exp(np.mean(np.log(Pb))) / np.mean(Pb))
    key = (sr, nfft, round(top))
    if key not in _FB_CACHE:
        _FB_CACHE[key] = (_mel_filters(sr, nfft, 100.0, top, N_MEL), _dct_matrix(N_MEL, N_CEP))
    fb, dct = _FB_CACHE[key]
    logmel = np.log(fb @ (P + 1e-12) + 1e-12)
    cep = dct @ logmel
    v = np.full(N_FEAT, np.nan, dtype=np.float32)
    v[0] = np.log2(f0) if np.isfinite(f0) else np.nan
    v[1] = conf
    v[2] = np.log2(centroid)
    v[3] = np.log2(rolloff)
    v[4] = np.log10(max(flat, 1e-6))
    v[5] = np.log2(max(dur_s, 0.01))
    v[6] = np.log2(ibi_s) if ibi_s else np.nan
    v[N_ACOUSTIC:] = cep
    return v, f0, centroid, rolloff


def embed_window(y, sr, a, b, win=15600):
    """The 0.975 s model input holding only this bark (peak-normalised, silence elsewhere), so a neighbouring bark or
    background cannot leak into the embedding. y at sr (16 kHz for YAMNet); a, b are sample indexes of the bark."""
    pre = int(0.04 * sr)
    seg = np.asarray(y[max(0, a - 0): min(len(y), b)], dtype=np.float32)[:win - pre]
    seg = seg - np.mean(seg)
    pk = float(np.max(np.abs(seg))) if len(seg) else 0.0
    out = np.zeros(win, dtype=np.float32)
    if pk > 1e-6:
        seg = seg / pk * 0.5
        fade = min(len(seg) // 4, int(0.01 * sr))
        if fade > 1:
            ramp = np.linspace(0, 1, fade, dtype=np.float32)
            seg = seg.copy(); seg[:fade] *= ramp; seg[-fade:] *= ramp[::-1]
        out[pre:pre + len(seg)] = seg
    return out


def extract_barks(y, sr=16000, native_sr=None, embedder=None, prev_onset_s=None):
    """Barks in one detection segment's audio `y` (at `sr`). prev_onset_s is the start time (s from the start of y) of the
    bark before the segment's first, if known (None otherwise). -> list of dicts with onset_s, dur_s, the display values,
    `feat` (float32 [N_FEAT]), `emb` (float32 [1024] or None), snr_db, usable."""
    y = np.asarray(y, dtype=np.float32)
    peaks, env, med = O.bark_peaks(y, sr, native_sr)
    out, prev = [], prev_onset_s
    step = O.STEP_S
    for p in peaks:
        a, b = _extent(env, med, p)
        s0 = max(0, int(a * step * sr) - int(0.01 * sr))
        s1 = min(len(y), int((b + 1) * step * sr + O.WIN_S * sr) + int(0.01 * sr))
        x = y[s0:s1]
        dur = (b - a + 1) * step
        onset = a * step
        ibi = (onset - prev) if prev is not None else None
        v, f0, cen, roll = acoustic_features(x, sr, native_sr, dur, ibi)
        emb = embedder(embed_window(y, sr, s0, s1)) if embedder is not None else None
        snr = float(env[p] - med[p])
        out.append({"onset_s": onset, "dur_s": dur, "f0_hz": None if not np.isfinite(f0) else float(f0), "centroid_hz": cen,
                    "rolloff_hz": roll, "ibi_s": ibi, "snr_db": snr, "feat": v,
                    "emb": None if emb is None else np.asarray(emb, dtype=np.float32),
                    "usable": bool(snr >= MIN_SNR_DB and dur >= MIN_DUR_S)})
        prev = onset
    return out


class Embedder:
    """YAMNet's 1024-number embedding (the average-pooled layer before the class layer), read from the TFLite model
    by keeping all tensors. Falls back to the 521 class scores when the tensor cannot be found."""
    def __init__(self, models=None):
        from pathlib import Path
        import warnings
        from ai_edge_litert.interpreter import Interpreter
        import yamnet as Y
        models = Path(models or Y.ROOT / "models")
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            self.interp = Interpreter(model_path=str(models / "yamnet.tflite"), experimental_preserve_all_tensors=True)
        self.interp.allocate_tensors()
        self.inp = self.interp.get_input_details()[0]["index"]
        self.out = self.interp.get_output_details()[0]["index"]
        self.idx = next((t["index"] for t in self.interp.get_tensor_details() if t["name"].endswith("layer28/reduce_mean")), None)

    def __call__(self, w):
        self.interp.set_tensor(self.inp, np.asarray(w, dtype=np.float32))
        self.interp.invoke()
        if self.idx is not None:
            return self.interp.get_tensor(self.idx).reshape(-1).astype(np.float32).copy()
        return self.interp.get_tensor(self.out).reshape(-1).astype(np.float32).copy()


# ---------------------------------------------------------------- feature model

def fit_model(F, E=None):
    """Robust scaling per column (median, 1.4826 MAD) and a PCA of the embeddings. F: [n, N_FEAT] with nan; E: [m, D] or None."""
    center = np.nanmedian(F, axis=0)
    center = np.where(np.isfinite(center), center, 0.0)
    mad = np.nanmedian(np.abs(F - center), axis=0)
    scale = np.where(np.isfinite(mad), 1.4826 * mad, 1.0)
    scale = np.maximum(scale, 0.05 * np.maximum(np.nanstd(F, axis=0), 1e-6))
    scale = np.maximum(scale, 1e-3)
    model = {"version": FEATURE_VERSION, "center": center.tolist(), "scale": scale.tolist(), "emb": None}
    if E is not None and len(E) >= 20:
        mu = E.mean(axis=0)
        _, s, vt = np.linalg.svd(E - mu, full_matrices=False)
        comp = vt[:EMB_PCA]
        for i in range(len(comp)):  # deterministic sign
            if comp[i][np.argmax(np.abs(comp[i]))] < 0:
                comp[i] = -comp[i]
        proj = (E - mu) @ comp.T
        sd = np.maximum(1.4826 * np.median(np.abs(proj - np.median(proj, axis=0)), axis=0), 1e-6)
        model["emb"] = {"mean": mu.tolist(), "components": comp.tolist(), "scale": sd.tolist(), "center": np.median(proj, axis=0).tolist()}
    return model


def transform(model, F, E=None):
    """-> Z [n, d]: weighted robust z-scores; nan -> 0 (neutral); clipped at 5. Distances in Z are comparable across groups."""
    c, s = np.array(model["center"]), np.array(model["scale"])
    Zf = np.clip(np.nan_to_num((F - c) / s, nan=0.0), -5, 5)
    parts = [Zf[:, :N_ACOUSTIC] * GROUP_WEIGHTS["acoustic"] / np.sqrt(N_ACOUSTIC),
             Zf[:, N_ACOUSTIC:] * GROUP_WEIGHTS["cepstrum"] / np.sqrt(N_CEP)]
    if model.get("emb") and E is not None:
        m = model["emb"]
        P = (E - np.array(m["mean"])) @ np.array(m["components"]).T
        Ze = np.clip((P - np.array(m["center"])) / np.array(m["scale"]), -5, 5)
        parts.append(Ze * GROUP_WEIGHTS["embedding"] / np.sqrt(Ze.shape[1]))
    return np.concatenate(parts, axis=1).astype(np.float64)


def pairwise(Z):
    sq = (Z * Z).sum(axis=1)
    d2 = sq[:, None] + sq[None, :] - 2 * Z @ Z.T
    return np.sqrt(np.maximum(d2, 0.0))


# ---------------------------------------------------------------- density clustering (HDBSCAN-style)

def density_clusters(Z, min_cluster_size=8, min_samples=5, min_prob=0.25):
    """Cluster Z [n, d] without knowing the number of clusters. Mutual-reachability single linkage, condensed tree,
    excess-of-mass selection (the HDBSCAN recipe, written out in numpy). A single dense group is accepted as one
    cluster. Points that fall out of their cluster early are labelled -1 (unassigned): a point stays only when its
    density level is at least `min_prob` of the cluster's densest point. -> (labels int[n], prob float[n])."""
    n = len(Z)
    labels = np.full(n, -1, dtype=np.int64)
    prob = np.zeros(n)
    if n < max(min_cluster_size, 3):
        return labels, prob
    D = pairwise(Z)
    k = min(min_samples, n - 1)
    core = np.partition(D, k, axis=1)[:, k]
    MR = np.maximum(np.maximum(D, core[:, None]), core[None, :])
    # minimum spanning tree (Prim)
    in_tree = np.zeros(n, bool); in_tree[0] = True
    best = MR[0].copy(); par = np.zeros(n, dtype=np.int64)
    edges = []
    for _ in range(n - 1):
        cand = np.where(in_tree, np.inf, best)
        j = int(np.argmin(cand))
        edges.append((cand[j], par[j], j)); in_tree[j] = True
        upd = (MR[j] < best) & ~in_tree
        best[upd] = MR[j][upd]; par[upd] = j
    edges.sort(key=lambda e: (e[0], e[1], e[2]))
    # single-linkage tree
    parent = list(range(2 * n - 1)); size = [1] * n + [0] * (n - 1)
    left = [-1] * (2 * n - 1); right = [-1] * (2 * n - 1); dist = [0.0] * (2 * n - 1)
    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]; a = parent[a]
        return a
    nxt = n
    for w, a, b in edges:
        ra, rb = find(a), find(b)
        left[nxt], right[nxt], dist[nxt] = ra, rb, float(w)
        size[nxt] = size[ra] + size[rb]
        parent[ra] = parent[rb] = nxt
        nxt += 1
    root = 2 * n - 2
    lam = lambda d: 1.0 / max(d, 1e-6)

    def points_of(node):
        out, st = [], [node]
        while st:
            x = st.pop()
            if x < n: out.append(x)
            else: st.extend((left[x], right[x]))
        return out

    # condensed tree: rows (parent cluster, child, lambda, child size); child < n are points, others are cluster ids >= n
    rows, birth = [], {n: 0.0}
    nxt_label = n + 1
    stack = [(root, n)]
    while stack:
        node, cl = stack.pop()
        if node < n:
            continue
        a, b = left[node], right[node]
        l = lam(dist[node])
        sa, sb = size[a], size[b]
        if sa >= min_cluster_size and sb >= min_cluster_size:
            for ch, sz in ((a, sa), (b, sb)):
                lab = nxt_label; nxt_label += 1
                birth[lab] = l
                rows.append((cl, lab, l, sz))
                stack.append((ch, lab))
        elif sa < min_cluster_size and sb < min_cluster_size:
            for p in points_of(a) + points_of(b):
                rows.append((cl, p, l, 1))
        else:
            small, big = (a, b) if sa < min_cluster_size else (b, a)
            for p in points_of(small):
                rows.append((cl, p, l, 1))
            stack.append((big, cl))
    stab = {c: 0.0 for c in birth}
    children = {c: [] for c in birth}
    for c, ch, l, sz in rows:
        stab[c] += (l - birth[c]) * sz
        if ch >= n:
            children[c].append(ch)
    selected = {c: True for c in birth}
    for c in sorted(birth, reverse=True):  # children have larger labels
        if c == n:
            continue
        sub = sum(stab[ch] for ch in children[c])
        if children[c] and sub > stab[c]:
            stab[c] = sub; selected[c] = False
        elif children[c]:
            st = list(children[c])
            while st:
                d = st.pop(); selected[d] = False; st.extend(children[d])
    chosen = [c for c in birth if c != n and selected[c]]
    if not chosen:
        chosen = [n]  # no real split: one dense group (or none after trimming)
    # members: points under each chosen cluster, each with the lambda at which it left
    point_lam = {}
    owner_of = {}
    for c, ch, l, sz in rows:
        if ch < n:
            point_lam[ch] = l; owner_of[ch] = c
    anc = {}
    for c in birth:
        for ch in children[c]:
            anc[ch] = c
    def top_chosen(c):
        while c is not None and c not in chosen:
            c = anc.get(c)
        return c
    members = {c: [] for c in chosen}
    for p, c in owner_of.items():
        t = top_chosen(c)
        if t is not None:
            members[t].append(p)
    for lab, c in enumerate(sorted(chosen, key=lambda c: min(members[c]) if members[c] else n)):
        pts = members[c]
        if len(pts) < min_cluster_size:
            continue
        lmax = max(point_lam[p] for p in pts)
        for p in pts:
            pr = min(1.0, point_lam[p] / lmax)
            if pr >= min_prob:
                labels[p] = lab; prob[p] = pr
    # drop clusters that trimming left too small
    for lab in np.unique(labels[labels >= 0]):
        if (labels == lab).sum() < min_cluster_size:
            prob[labels == lab] = 0.0; labels[labels == lab] = -1
    return labels, prob


def two_means(Z):
    """Deterministic 2-means (start from the two most distant of a few extreme points). -> bool array: second group."""
    if len(Z) < 2:
        return np.zeros(len(Z), bool)
    m = Z.mean(axis=0)
    a = int(np.argmax(((Z - m) ** 2).sum(axis=1)))
    b = int(np.argmax(((Z - Z[a]) ** 2).sum(axis=1)))
    c = np.stack([Z[a], Z[b]])
    g = np.zeros(len(Z), bool)
    for _ in range(50):
        d = ((Z[:, None, :] - c[None, :, :]) ** 2).sum(axis=2)
        ng = d[:, 1] < d[:, 0]
        if ng.all() or (~ng).all() or (ng == g).all():
            g = ng; break
        g = ng
        c = np.stack([Z[~g].mean(axis=0), Z[g].mean(axis=0)])
    return g


# ---------------------------------------------------------------- persistence

def _blob(a):
    return None if a is None else np.asarray(a, dtype=np.float32).tobytes()


def _unblob(b, n):
    return None if b is None else np.frombuffer(b, dtype=np.float32, count=n)


def store_barks(conn, detection_id, device_id, det_start_ms, barks, now_ms=None, commit_outside=True):
    """Insert bark_features rows for one detection (call inside the caller's transaction). onset_ms is wall-clock."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    for b in barks:
        conn.execute("""INSERT INTO bark_features (detection_id, device_id, onset_ms, dur_ms, f0_hz, centroid_hz, rolloff_hz, ibi_ms, snr_db,
                        usable, feature_version, feat, emb, created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                     (detection_id, device_id, int(round(det_start_ms + b["onset_s"] * 1000)), int(round(b["dur_s"] * 1000)), b["f0_hz"],
                      b["centroid_hz"], b["rolloff_hz"], None if b["ibi_s"] is None else b["ibi_s"] * 1000, b["snr_db"], int(b["usable"]),
                      FEATURE_VERSION, _blob(b["feat"]), _blob(b["emb"]), now_ms))


def load_model(conn):
    r = conn.execute("SELECT value FROM meta WHERE key = ?", (MODEL_KEY,)).fetchone()
    return json.loads(r[0]) if r else None


def save_model(conn, model):
    conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (MODEL_KEY, json.dumps(model)))


def _eligible(conn, only_unassigned=False):
    """Barks that may be grouped: usable, current feature version, not in a rejected episode."""
    sql = """SELECT b.id, b.voice_id, b.voice_source, b.feat, b.emb FROM bark_features b
             JOIN detections d ON d.id = b.detection_id LEFT JOIN episodes e ON e.id = d.episode_id
             WHERE b.usable = 1 AND b.feature_version = ? AND COALESCE(e.status, '') != 'rejected'"""
    if only_unassigned:
        sql += " AND b.voice_id IS NULL"
    sql += " ORDER BY b.id"
    return conn.execute(sql, (FEATURE_VERSION,)).fetchall()


def _matrix(rows):
    F = np.stack([_unblob(r["feat"], N_FEAT) for r in rows]) if rows else np.zeros((0, N_FEAT))
    has = [r["emb"] is not None for r in rows]
    E = None
    if rows and all(has):
        n = len(rows[0]["emb"]) // 4
        E = np.stack([_unblob(r["emb"], n) for r in rows])
    return F.astype(np.float64), (None if E is None else E.astype(np.float64))


def _active_voices(conn):
    return [r["id"] for r in conn.execute("SELECT id FROM voices WHERE merged_into IS NULL ORDER BY id").fetchall()]


def _protos(conn, Zall, id_index, voice_ids, q):
    """prototype (mean of members) and radius (q-th percentile of member distances) per voice, from owner-or-auto members."""
    out = {}
    for vid in voice_ids:
        ids = [r[0] for r in conn.execute("SELECT id FROM bark_features WHERE voice_id = ? AND usable = 1 AND feature_version = ?", (vid, FEATURE_VERSION))]
        idx = [id_index[i] for i in ids if i in id_index]
        if len(idx) < 3:
            continue
        Z = Zall[idx]
        c = Z.mean(axis=0)
        d = np.sqrt(((Z - c) ** 2).sum(axis=1))
        out[vid] = (c, max(float(np.percentile(d, q)), 0.15), len(idx))
    return out


def update(conn, params=None, now_ms=None, log=None):
    """Group new barks. Returns {"barks", "matched", "new_voices", "unassigned", "model_fitted"}. Safe to re-run."""
    P = {**DEFAULTS, **(params or {})}
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    rows = _eligible(conn)
    stats = {"barks": len(rows), "matched": 0, "new_voices": 0, "unassigned": 0, "model_fitted": False}
    if len(rows) < P["min_cluster_size"]:
        stats["unassigned"] = len(rows)
        return stats
    F, E = _matrix(rows)
    model = load_model(conn)
    conn.execute("BEGIN IMMEDIATE")
    try:
        if model is None:
            model = fit_model(F, E)
            save_model(conn, model); stats["model_fitted"] = True
        if model.get("emb") is None:
            E = None
        elif E is None:  # the model uses embeddings but some barks have none: use acoustic parts only for all this run
            model = {**model, "emb": None}
        Z = transform(model, F, E)
        id_index = {r["id"]: i for i, r in enumerate(rows)}
        active = _active_voices(conn)
        protos = _protos(conn, Z, id_index, active, P["radius_q"])

        def match(zi):
            if not protos:
                return None
            ds = sorted((float(np.sqrt(((zi - c) ** 2).sum())), vid, r) for vid, (c, r, _) in protos.items())
            d1, v1, r1 = ds[0]
            if d1 > P["match_scale"] * r1:
                return None
            if len(ds) > 1 and d1 > P["match_margin"] * ds[1][0]:
                return None
            return v1, d1, r1

        def assign(bid, vid, d, r):
            conf = float(max(0.0, min(1.0, 1.0 - d / (P["match_scale"] * r))))
            conn.execute("UPDATE bark_features SET voice_id = ?, voice_source = 'auto', voice_dist = ?, voice_conf = ? WHERE id = ? AND voice_id IS NULL",
                         (vid, d, conf, bid))

        un = [r["id"] for r in rows if r["voice_id"] is None]
        # 1. existing voices first
        rest = []
        for bid in un:
            m = match(Z[id_index[bid]])
            if m:
                assign(bid, *m); stats["matched"] += 1
            else:
                rest.append(bid)
        # 2. new dense groups among the rest (evenly spaced sample when there are very many)
        if len(rest) >= P["min_cluster_size"]:
            samp = rest if len(rest) <= P["sample_cap"] else [rest[i] for i in np.linspace(0, len(rest) - 1, P["sample_cap"]).astype(int)]
            labels, prob = density_clusters(Z[[id_index[b] for b in samp]], P["min_cluster_size"], P["min_samples"], P["min_prob"])
            made = {}
            for lab in sorted(set(labels[labels >= 0].tolist())):
                vid = int(conn.execute("INSERT INTO voices (created_ms, updated_ms) VALUES (?, ?)", (now_ms, now_ms)).lastrowid)
                made[lab] = vid; stats["new_voices"] += 1
            for b, lab, pr in zip(samp, labels, prob):
                if lab >= 0:
                    conn.execute("UPDATE bark_features SET voice_id = ?, voice_source = 'auto', voice_dist = NULL, voice_conf = ? WHERE id = ? AND voice_id IS NULL",
                                 (made[int(lab)], float(pr), b))
            # the rest of the unassigned, against the new voices
            protos = _protos(conn, Z, id_index, active + list(made.values()), P["radius_q"])
            placed = set(b for b, lab in zip(samp, labels) if lab >= 0)
            for bid in rest:
                if bid in placed:
                    continue
                m = match(Z[id_index[bid]])
                if m:
                    assign(bid, *m); stats["matched"] += 1
        refresh_voices(conn, now_ms)
        stats["unassigned"] = conn.execute(
            """SELECT COUNT(*) FROM bark_features b JOIN detections d ON d.id = b.detection_id LEFT JOIN episodes e ON e.id = d.episode_id
               WHERE b.usable = 1 AND b.voice_id IS NULL AND COALESCE(e.status, '') != 'rejected'""").fetchone()[0]
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('voice_last_run_ms', ?)", (str(now_ms),))
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('voice_last_run_barks', ?)", (str(len(rows)),))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK"); raise
    if log:
        log("voices_updated", **stats)
    return stats


def refresh_voices(conn, now_ms):
    """n_barks and a short summary (median f0, centroid, duration) per active voice (barks of rejected episodes excluded)."""
    for vid in _active_voices(conn):
        rows = conn.execute("""SELECT b.f0_hz, b.centroid_hz, b.dur_ms, b.ibi_ms FROM bark_features b JOIN detections d ON d.id = b.detection_id
                               LEFT JOIN episodes e ON e.id = d.episode_id WHERE b.voice_id = ? AND COALESCE(e.status, '') != 'rejected'""", (vid,)).fetchall()
        med = lambda xs: None if not xs else float(np.median(xs))
        s = {"f0_hz": med([r[0] for r in rows if r[0]]), "centroid_hz": med([r[1] for r in rows if r[1]]),
             "dur_ms": med([r[2] for r in rows if r[2]]), "ibi_ms": med([r[3] for r in rows if r[3] and r[3] < 3000])}
        conn.execute("UPDATE voices SET n_barks = ?, summary_json = ?, updated_ms = ? WHERE id = ?", (len(rows), json.dumps(s), now_ms, vid))


# ---------------------------------------------------------------- owner actions (the review page calls the same ones through the API)

def _event(conn, action, voice_id, detail, now_ms):
    conn.execute("INSERT INTO voice_events (at_ms, action, voice_id, detail_json) VALUES (?,?,?,?)", (now_ms, action, voice_id, json.dumps(detail)))


def voice_rename(conn, vid, name, now_ms=None):
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    name = (name or "").strip()[:80] or None
    conn.execute("UPDATE voices SET name = ?, updated_ms = ? WHERE id = ? AND merged_into IS NULL", (name, now_ms, vid))
    _event(conn, "rename", vid, {"name": name}, now_ms)


def voice_merge(conn, src, dst, now_ms=None):
    """Move every bark of `src` into `dst`; `src` stays as a row (merged_into) so ids are never reused. Owner-assigned."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if src == dst:
        raise ValueError("cannot merge a voice into itself")
    for v in (src, dst):
        if conn.execute("SELECT 1 FROM voices WHERE id = ? AND merged_into IS NULL", (v,)).fetchone() is None:
            raise ValueError(f"no such voice {v}")
    conn.execute("BEGIN IMMEDIATE")
    try:
        n = conn.execute("UPDATE bark_features SET voice_id = ?, voice_source = 'owner' WHERE voice_id = ?", (dst, src)).rowcount
        conn.execute("UPDATE voices SET merged_into = ?, updated_ms = ? WHERE id = ?", (dst, now_ms, src))
        conn.execute("UPDATE voices SET name = COALESCE(name, (SELECT name FROM voices WHERE id = ?)) WHERE id = ?", (src, dst))
        refresh_voices(conn, now_ms); _event(conn, "merge", dst, {"from": src, "barks": n}, now_ms)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK"); raise
    return n


def voice_split(conn, vid, bark_ids=None, now_ms=None):
    """Move barks out of voice `vid` into a new voice (owner-assigned). With no bark_ids the voice is divided in two by
    2-means on the stored features and the smaller half moves. Returns the new voice id."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if conn.execute("SELECT 1 FROM voices WHERE id = ? AND merged_into IS NULL", (vid,)).fetchone() is None:
        raise ValueError(f"no such voice {vid}")
    members = [r[0] for r in conn.execute("SELECT id FROM bark_features WHERE voice_id = ? ORDER BY id", (vid,))]
    if bark_ids:
        move = [b for b in bark_ids if b in set(members)]
        if not move:
            raise ValueError("none of those barks are in this voice")
    else:
        model = load_model(conn)
        rows = [r for r in conn.execute("SELECT id, feat, emb FROM bark_features WHERE voice_id = ? AND usable = 1 AND feature_version = ? ORDER BY id", (vid, FEATURE_VERSION))]
        if model is None or len(rows) < 4:
            raise ValueError("too few barks to split")
        F, E = _matrix(rows)
        g = two_means(transform(model, F, E if model.get("emb") else None))
        if g.all() or not g.any():
            raise ValueError("the barks do not separate into two groups")
        pick = g if g.sum() <= (~g).sum() else ~g
        move = [r["id"] for r, p in zip(rows, pick) if p]
    conn.execute("BEGIN IMMEDIATE")
    try:
        new = int(conn.execute("INSERT INTO voices (created_ms, updated_ms) VALUES (?, ?)", (now_ms, now_ms)).lastrowid)
        for i in range(0, len(move), 500):
            part = move[i:i + 500]
            conn.execute(f"UPDATE bark_features SET voice_id = ?, voice_source = 'owner' WHERE id IN ({','.join('?' * len(part))})", [new] + part)
        refresh_voices(conn, now_ms); _event(conn, "split", vid, {"new_voice": new, "barks": len(move)}, now_ms)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK"); raise
    return new


def main():
    import argparse
    import db as D
    ap = argparse.ArgumentParser(description="group barks into voices; owner actions")
    ap.add_argument("--home", required=True)
    ap.add_argument("action", choices=["run", "list", "split-auto"])
    ap.add_argument("--voice", type=int)
    a = ap.parse_args()
    conn = D.connect(Path(a.home) / "db" / "rbl.sqlite")
    if a.action == "run":
        print(json.dumps(update(conn)))
    elif a.action == "split-auto":
        print(json.dumps({"new_voice": voice_split(conn, a.voice)}))
    else:
        for r in conn.execute("SELECT id, name, n_barks, merged_into FROM voices ORDER BY id"):
            print(dict(r))


if __name__ == "__main__":
    main()

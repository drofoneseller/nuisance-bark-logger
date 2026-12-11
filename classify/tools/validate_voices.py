"""Validate the voice grouping on synthetic dogs (see classify/synth.py) and print a table for docs/BUILD_LOG.md.

  .venv/bin/python classify/tools/validate_voices.py [--no-embedding] [--seeds 3]

Each scenario builds scenes of bark bursts from several synthetic dogs mixed with noise, sends them through a G.711
8 kHz round trip, finds barks with the program's own bark finder, extracts features, groups them, and compares the
groups with the truth. Purity: of the barks that got a voice, the share that belong to the majority true dog of
their voice. Unassigned: share of found barks left without a voice. Real dogs are not synthetic; real accuracy is unknown."""
import argparse, sys
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import synth as S  # noqa: E402
import voices as V  # noqa: E402

SCENARIOS = {
    "A clean, 3 dogs": dict(dogs=["big", "small", "medium"], noise=-40, lvl=(0.5, 0.9), wind=0.0, overlap=False),
    "B 4 dogs (medium and hoarse alike)": dict(dogs=["big", "small", "medium", "hoarse"], noise=-40, lvl=(0.5, 0.9), wind=0.0, overlap=False),
    "C far away + wind, 3 dogs": dict(dogs=["big", "small", "medium"], noise=-34, lvl=(0.08, 0.3), wind=0.02, overlap=False),
    "D two dogs barking together": dict(dogs=["big", "small", "medium"], noise=-40, lvl=(0.5, 0.9), wind=0.0, overlap=True),
    "F hard: two dogs sound alike": dict(dogs=["big", "medium", "medium_b"], noise=-40, lvl=(0.5, 0.9), wind=0.0, overlap=False),
    "E one dog only": dict(dogs=["big"], noise=-40, lvl=(0.5, 0.9), wind=0.0, overlap=False),
}


def make(cfg, seed, bursts_per_dog=14):
    rng = np.random.default_rng(seed)
    audio_parts, truth_all, offset = [], [], 0.0
    order = [d for d in cfg["dogs"] for _ in range(bursts_per_dog)]
    rng.shuffle(order)
    i = 0
    while i < len(order):
        dog = order[i]
        ev = S.burst_events(dog, 1.0, rng, level=cfg["lvl"])
        if cfg["overlap"] and i + 1 < len(order) and rng.random() < 0.5:
            ev += S.burst_events(order[i + 1], 1.0 + rng.uniform(0, 1.5), rng, level=cfg["lvl"]); i += 1
        i += 1
        total = max(t for _, t, _ in ev) + 2.5
        y, truth = S.scene(ev, total, rng, noise_db=cfg["noise"], wind=cfg["wind"])
        y = S.g711_roundtrip(y)
        audio_parts.append((y, truth, offset)); offset += len(y) / S.SR
    return audio_parts


def run(cfg, seed, embedder):
    parts = make(cfg, seed)
    feats, embs, labels_true, missed_truth, total_truth, ghosts = [], [], [], 0, 0, 0
    for y, truth, off in parts:
        bs = V.extract_barks(y, S.SR, 8000, embedder=embedder)
        total_truth += len(truth)
        used = set()
        for b in bs:
            if not b["usable"]:
                continue
            m = [(abs(b["onset_s"] - (t0)), k) for k, (dog, t0, t1) in enumerate(truth) if k not in used and -0.12 < b["onset_s"] - t0 < 0.15 + (t1 - t0)]
            if m:
                k = min(m)[1]; used.add(k)
                feats.append(b["feat"]); embs.append(b["emb"]); labels_true.append(truth[k][0])
            else:
                ghosts += 1
        missed_truth += len(truth) - len(used)
    F = np.stack(feats).astype(float)
    E = np.stack(embs).astype(float) if embedder is not None else None
    model = V.fit_model(F, E)
    Z = V.transform(model, F, E)
    lab, prob = V.density_clusters(Z, V.DEFAULTS["min_cluster_size"], V.DEFAULTS["min_samples"], V.DEFAULTS["min_prob"])
    truth_arr = np.array(labels_true)
    assigned = lab >= 0
    pur_num = 0
    for c in np.unique(lab[assigned]):
        t = truth_arr[lab == c]
        pur_num += max((t == d).sum() for d in set(t))
    purity = pur_num / max(assigned.sum(), 1)
    # per dog: share of its barks that landed in its main cluster
    return dict(truth=total_truth, found=len(F), missed=missed_truth, clusters=len(np.unique(lab[assigned])), true_dogs=len(set(labels_true)),
                purity=purity, unassigned=1 - assigned.mean())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-embedding", action="store_true")
    ap.add_argument("--seeds", type=int, default=3)
    a = ap.parse_args()
    embedder = None if a.no_embedding else V.Embedder()
    print(f"embedding: {'YAMNet 1024-d (PCA 8)' if embedder else 'none (acoustic features only)'}; seeds 1..{a.seeds}")
    print(f"{'scenario':38s} {'true':>5s} {'found':>5s} {'dogs':>4s} {'voices':>6s} {'purity':>7s} {'unassigned':>10s}")
    for name, cfg in SCENARIOS.items():
        rs = [run(cfg, s, embedder) for s in range(1, a.seeds + 1)]
        avg = lambda k: float(np.mean([r[k] for r in rs]))
        print(f"{name:38s} {avg('truth'):5.0f} {avg('found'):5.0f} {rs[0]['true_dogs']:4d} {avg('clusters'):6.1f} {avg('purity'):7.1%} {avg('unassigned'):10.1%}")


if __name__ == "__main__":
    main()

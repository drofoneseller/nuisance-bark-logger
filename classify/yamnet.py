"""YAMNet bark scoring shared by the logger (clip scans now; the phase 2 worker later).
Same method as spike/classify/yamnet_bark.py: 16 kHz mono, 0.975 s windows, 0.48 s hop; the dog
score is the max over Dog, Bark, Yip, Howl, Bow-wow, Growling and Whimper (dog)."""
import csv, hashlib
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
WIN, HOP, SR = 15600, 7680, 16000
DOG_NAMES = {"Dog", "Bark", "Yip", "Howl", "Bow-wow", "Growling", "Whimper (dog)"}


def model_sha256(models=None):
    models = Path(models or ROOT / "models")
    return hashlib.sha256((models / "yamnet.tflite").read_bytes()).hexdigest()


def load_model(models=None):
    from ai_edge_litert.interpreter import Interpreter
    models = Path(models or ROOT / "models")
    interp = Interpreter(model_path=str(models / "yamnet.tflite"))
    interp.allocate_tensors()
    names = [r["display_name"] for r in csv.DictReader(open(models / "yamnet_class_map.csv"))]
    return interp, names, [i for i, n in enumerate(names) if n in DOG_NAMES]


def frame_scores(interp, y):
    inp = interp.get_input_details()[0]["index"]
    out = interp.get_output_details()[0]["index"]
    scores = []
    for s in range(0, max(1, len(y) - WIN + 1), HOP):
        w = y[s:s + WIN]
        if len(w) < WIN:
            w = np.pad(w, (0, WIN - len(w)))
        interp.set_tensor(inp, w.astype(np.float32))
        interp.invoke()
        scores.append(interp.get_tensor(out)[0].copy())
    return np.array(scores)


def segments(hot, max_gap_frames=2):
    """Hot frames no more than max_gap_frames apart form one segment -> [(first, last)] frame indexes."""
    segs, start, last = [], None, None
    for i, h in enumerate(hot):
        if h:
            if start is None:
                start = i
            elif i - last > max_gap_frames + 1:
                segs.append((start, last)); start = i
            last = i
    if start is not None:
        segs.append((start, last))
    return segs

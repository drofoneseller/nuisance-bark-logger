import sys
from pathlib import Path
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "classify"))
import db as D  # noqa: E402


def make_db(path):
    conn = D.connect(path)
    for f in sorted((ROOT / "db" / "migrations").glob("*.sql")):
        conn.executescript(f.read_text())
    conn.execute("INSERT INTO devices (id, source, source_device_id, name) VALUES (1, 'ring', 'dev-1', 'Test camera')")
    return conn


@pytest.fixture
def conn(tmp_path):
    return make_db(tmp_path / "t.sqlite")


CFG = {"timezone": "America/Denver", "classifier": {"threshold": 0.3, "review_min_peak": 0.5},
       "episodes": {"merge_gap_s": 60, "pad_s": 60}, "night": {"start": "22:00", "end": "07:00"}, "storage": {"media_root": None}}

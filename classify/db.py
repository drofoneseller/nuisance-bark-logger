"""SQLite access for the worker (stdlib only) and the write-once file registry (DESIGN 9),
mirroring src/core/files.mjs: temp file, fsync, rename, directory fsync, chmod 0444, SHA-256 while
writing, verified by re-reading, and a `files` row."""
import hashlib, json, os, sqlite3, time
from pathlib import Path


def connect(path):
    conn = sqlite3.connect(str(path), timeout=30, isolation_level=None)  # autocommit; we use explicit BEGIN
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


class tx:
    """with tx(conn): ... -> BEGIN IMMEDIATE / COMMIT / ROLLBACK"""
    def __init__(self, conn): self.conn = conn
    def __enter__(self): self.conn.execute("BEGIN IMMEDIATE"); return self.conn
    def __exit__(self, et, ev, tb):
        self.conn.execute("ROLLBACK" if et else "COMMIT")
        return False


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def _fsync_dir(d):
    fd = os.open(d, os.O_RDONLY)
    try: os.fsync(fd)
    finally: os.close(fd)


def register_file(conn, root, rel, data, *, kind, device_id=None, session_id=None, span_start_ms=None,
                  span_end_ms=None, source="live", derived_from=None, derivation=None, retention="buffer", now_ms=None):
    """Write `data` (bytes) to root/rel once (never overwrite) and add the files row. Returns the row id."""
    dest = Path(root) / rel
    if dest.exists():
        raise FileExistsError(f"refusing to overwrite {rel}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + f".tmp-{os.getpid()}-{int(time.time() * 1000)}")
    sha = hashlib.sha256(data).hexdigest()
    with open(tmp, "xb") as f:
        f.write(data); f.flush(); os.fsync(f.fileno())
    os.rename(tmp, dest)
    _fsync_dir(dest.parent)
    os.chmod(dest, 0o444)
    if sha256_file(dest) != sha:
        raise IOError(f"verification failed for {rel}")
    cur = conn.execute(
        """INSERT INTO files (kind, path, sha256, bytes, created_ms, device_id, session_id, span_start_ms, span_end_ms,
                              source, derived_from, derivation, retention) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (kind, str(rel), sha, len(data), now_ms if now_ms is not None else int(time.time() * 1000), device_id, session_id,
         span_start_ms, span_end_ms, source, json.dumps(derived_from) if derived_from is not None else None,
         json.dumps(derivation) if derivation is not None else None, retention))
    return cur.lastrowid

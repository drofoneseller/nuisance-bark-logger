"""Small ffprobe helper: the native sample rate of a stored file. Cameras with G.711 audio record at 8 kHz;
the chunks keep that rate. YAMNet needs 16 kHz, so the worker resamples in memory (ffmpeg, to a pipe) and
never writes the resampled audio."""
import json, subprocess

DEFAULT_RATE = 16000


def probe_rate(path, default=DEFAULT_RATE):
    try:
        p = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate",
                            "-of", "json", str(path)], capture_output=True, timeout=30)
        rate = int(json.loads(p.stdout)["streams"][0]["sample_rate"])
        return rate if rate > 0 else default
    except Exception:
        return default

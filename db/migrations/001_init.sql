-- ring-bark-logger schema v1 (DESIGN 16 plus Revision 2 additions)
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);          -- schema_version, install_id

CREATE TABLE devices (
  id               INTEGER PRIMARY KEY,
  source           TEXT NOT NULL,              -- 'ring' (later 'rtsp', 'mic', 'ring247')
  source_device_id TEXT NOT NULL,
  name             TEXT NOT NULL,
  model            TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  ring247          TEXT NOT NULL DEFAULT 'unknown',   -- on | off | unknown (owner-declared)
  UNIQUE (source, source_device_id)
);

CREATE TABLE runs (                            -- one row per daemon start
  id            INTEGER PRIMARY KEY,
  started_ms    INTEGER NOT NULL,
  ended_ms      INTEGER,
  end_reason    TEXT,
  last_alive_ms INTEGER NOT NULL,              -- heartbeat, every 10 s
  host          TEXT NOT NULL,
  versions_json TEXT NOT NULL,                 -- app, git commit, node, ffmpeg, ring-client-api, python, model sha256
  config_json   TEXT NOT NULL
);

CREATE TABLE sessions (                        -- one live-view session
  id              INTEGER PRIMARY KEY,
  run_id          INTEGER NOT NULL REFERENCES runs(id),
  device_id       INTEGER NOT NULL REFERENCES devices(id),
  opened_ms       INTEGER NOT NULL,
  first_audio_ms  INTEGER,
  last_alive_ms   INTEGER,
  closed_ms       INTEGER,
  close_reason    TEXT,     -- session_cap | ring_drop | no_first_audio | stall | auth_required | throttled | shutdown | crash
  close_body_json TEXT,
  ring_event_id   TEXT,     -- Ring's on_demand (Live View) event for this session, once matched
  codec           TEXT,
  ssrc            INTEGER,
  timing_method   TEXT,     -- rtp | arrival
  fit_offset_ms   REAL,     -- a in wall = x + a + b*x
  fit_drift_ppm   REAL,
  jitter_p50_ms   REAL,
  jitter_p99_ms   REAL,
  rtcp_sr_count   INTEGER,
  rtcp_offset_ms  REAL,
  pkts            INTEGER,
  lost_pkts       INTEGER,
  late_pkts       INTEGER,
  dtx_fill_ms     INTEGER,
  loss_fill_ms    INTEGER,
  audio_bytes     INTEGER,
  video_bytes     INTEGER
);

CREATE TABLE files (                           -- every file written or downloaded
  id              INTEGER PRIMARY KEY,
  kind            TEXT NOT NULL,   -- chunk_opus | timemap | ring_clip | clip_provenance | excerpt | spectrogram | manifest | report | export
  path            TEXT NOT NULL UNIQUE,         -- relative to RBL_HOME or the media root
  sha256          TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  created_ms      INTEGER NOT NULL,
  device_id       INTEGER REFERENCES devices(id),
  session_id      INTEGER REFERENCES sessions(id),
  chunk_index     INTEGER,
  span_start_ms   INTEGER,                      -- wall-clock span covered, for media
  span_end_ms     INTEGER,
  media_start_smp INTEGER,                      -- chunks: first sample (48 kHz) in session media time
  media_samples   INTEGER,
  source          TEXT,                         -- live | ring247-api | liveview | manual
  derived_from    TEXT,                         -- JSON array of file ids
  derivation      TEXT,                         -- tool, version, arguments
  retention       TEXT NOT NULL DEFAULT 'buffer', -- buffer | pinned | evidence
  deleted_ms      INTEGER,
  delete_reason   TEXT
);
CREATE INDEX files_span ON files (device_id, span_start_ms);

CREATE TABLE coverage_spans (
  id          INTEGER PRIMARY KEY,
  device_id   INTEGER NOT NULL REFERENCES devices(id),
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL CHECK (end_ms >= start_ms),
  state       TEXT NOT NULL,       -- listening | silent | not_listening
  verified    INTEGER NOT NULL DEFAULT 1,   -- 0 for silent spans without RTCP evidence
  reason      TEXT,                -- not_listening reasons, section 6.4
  session_id  INTEGER REFERENCES sessions(id),
  backup_247  TEXT                 -- n/a | expected | present | absent | backfilled
);
CREATE INDEX coverage_time ON coverage_spans (device_id, start_ms);

CREATE TABLE chunk_progress (                  -- worker bookkeeping
  file_id       INTEGER PRIMARY KEY REFERENCES files(id),
  classified_ms INTEGER NOT NULL,
  frames        INTEGER NOT NULL,
  hot_frames    INTEGER NOT NULL
);

CREATE TABLE episodes (
  id               INTEGER PRIMARY KEY,
  start_ms         INTEGER NOT NULL,
  end_ms           INTEGER NOT NULL,
  active_ms        INTEGER NOT NULL,            -- union of detection segments
  detections       INTEGER NOT NULL,
  barks_est        INTEGER,
  peak_score       REAL NOT NULL,
  mean_score       REAL NOT NULL,
  night_ms         INTEGER NOT NULL,
  bridged_gap_ms   INTEGER NOT NULL DEFAULT 0,
  coverage_pct     REAL NOT NULL,               -- listening inside [start, end]
  sources          TEXT NOT NULL,               -- live | live+ring247 | ring247
  flags            TEXT,                        -- JSON: starts_at_gap, ends_at_gap, low_confidence, adjacent_to
  merge_gap_s      REAL NOT NULL,
  status           TEXT NOT NULL,               -- open | pending_review | confirmed | rejected | unsure
  excerpt_file_id  INTEGER REFERENCES files(id),
  ring_clip_status TEXT NOT NULL DEFAULT 'queued',  -- not_applicable | queued | fetching | fetched | partial | failed | expired | manual_pending
  timing_lag_ms    REAL,
  timing_peak      REAL,
  timing_status    TEXT,                        -- pass | weak | fail | aligned_only
  created_ms       INTEGER NOT NULL,
  updated_ms       INTEGER NOT NULL
);
CREATE INDEX episodes_time ON episodes (start_ms);

CREATE TABLE detections (
  id            INTEGER PRIMARY KEY,
  device_id     INTEGER NOT NULL REFERENCES devices(id),
  source        TEXT NOT NULL,                  -- live | ring247
  session_id    INTEGER REFERENCES sessions(id),
  clip_file_id  INTEGER REFERENCES files(id),   -- for ring247 backfill
  media_start_s REAL NOT NULL,
  media_end_s   REAL NOT NULL,
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER NOT NULL,
  peak_score    REAL NOT NULL,
  mean_score    REAL NOT NULL,
  hot_frames    INTEGER NOT NULL,
  barks_est     INTEGER,
  top_classes   TEXT,                           -- JSON
  model_sha256  TEXT NOT NULL,
  threshold     REAL NOT NULL,
  episode_id    INTEGER REFERENCES episodes(id)
);
CREATE INDEX detections_time ON detections (start_ms);

CREATE TABLE ring_events (                     -- Ring's own events and markers, raw
  id            INTEGER PRIMARY KEY,
  device_id     INTEGER NOT NULL REFERENCES devices(id),
  ring_event_id TEXT NOT NULL,
  label         TEXT NOT NULL,                  -- dog_barking | motion | person | live_view | other
  kind_raw      TEXT NOT NULL,
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER,
  raw_json      TEXT NOT NULL,
  fetched_ms    INTEGER NOT NULL,
  UNIQUE (device_id, ring_event_id)
);

CREATE TABLE clip_jobs (
  id                INTEGER PRIMARY KEY,
  device_id         INTEGER NOT NULL REFERENCES devices(id),
  purpose           TEXT NOT NULL,              -- episode | gap_backfill | marker | manual_window
  episode_id        INTEGER REFERENCES episodes(id),
  coverage_span_id  INTEGER REFERENCES coverage_spans(id),
  ring_event_row    INTEGER REFERENCES ring_events(id),   -- purpose 'marker' (Revision 2)
  backend           TEXT,                       -- ring247-api | liveview | manual
  want_start_ms     INTEGER NOT NULL,
  want_end_ms       INTEGER NOT NULL,
  part              INTEGER NOT NULL DEFAULT 1,
  sampled           INTEGER NOT NULL DEFAULT 0,
  state             TEXT NOT NULL,              -- queued | requested | downloading | done | failed | deferred | expired
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms   INTEGER,
  deadline_ms       INTEGER NOT NULL,
  last_error        TEXT,
  file_id           INTEGER REFERENCES files(id),
  reported_start_ms INTEGER,
  reported_end_ms   INTEGER,
  created_ms        INTEGER NOT NULL,
  updated_ms        INTEGER NOT NULL
);

CREATE TABLE reviews (                         -- append-only
  id            INTEGER PRIMARY KEY,
  episode_id    INTEGER NOT NULL REFERENCES episodes(id),
  decision      TEXT NOT NULL CHECK (decision IN ('confirm', 'reject', 'unsure')),
  reviewer      TEXT NOT NULL,
  decided_ms    INTEGER NOT NULL,
  note          TEXT,
  played_json   TEXT NOT NULL,                  -- [[from_s, to_s], ...] of episode audio played
  played_s      REAL NOT NULL,
  ui_version    TEXT NOT NULL,
  snapshot_json TEXT NOT NULL                   -- episode row and file hashes at decision time
);

CREATE TABLE clock_checks (
  id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, server TEXT NOT NULL,
  offset_ms REAL, rtt_ms REAL, ok INTEGER NOT NULL
);

CREATE TABLE alerts (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL, severity TEXT NOT NULL,
  first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, count INTEGER NOT NULL,
  message TEXT NOT NULL, resolved_ms INTEGER, last_notified_ms INTEGER
);

CREATE TABLE manifests (
  day         TEXT PRIMARY KEY,                 -- YYYY-MM-DD local
  file_id     INTEGER NOT NULL REFERENCES files(id),
  sha256      TEXT NOT NULL,
  prev_sha256 TEXT,
  created_ms  INTEGER NOT NULL
);

CREATE TABLE reports (
  id INTEGER PRIMARY KEY, generated_ms INTEGER NOT NULL,
  from_day TEXT NOT NULL, to_day TEXT NOT NULL, params_json TEXT NOT NULL,
  folder TEXT NOT NULL, sha256sums_file_id INTEGER REFERENCES files(id)
);

CREATE VIEW episode_ring_markers AS
  SELECT e.id AS episode_id, r.id AS ring_event_row, r.start_ms, r.label, r.kind_raw
  FROM episodes e
  JOIN ring_events r
    ON r.label = 'dog_barking'
   AND r.start_ms BETWEEN e.start_ms - 30000 AND e.end_ms + 30000;

-- Append-only guards. Same pattern for ring_events, clock_checks and manifests.
CREATE TRIGGER reviews_no_update BEFORE UPDATE ON reviews
  BEGIN SELECT RAISE(ABORT, 'reviews are append-only'); END;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews
  BEGIN SELECT RAISE(ABORT, 'reviews are append-only'); END;
CREATE TRIGGER files_identity BEFORE UPDATE OF kind, path, sha256, bytes, created_ms ON files
  BEGIN SELECT RAISE(ABORT, 'file identity is immutable'); END;
CREATE TRIGGER files_no_delete BEFORE DELETE ON files
  BEGIN SELECT RAISE(ABORT, 'set deleted_ms instead of deleting the row'); END;

-- Revision 2: Ring's own timeline listing, kept as spans (footage present, or Ring's own Gap items).
CREATE TABLE ring_footage_spans (
  id          INTEGER PRIMARY KEY,
  device_id   INTEGER NOT NULL REFERENCES devices(id),
  kind        TEXT NOT NULL,              -- footage | gap
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  schema_raw  TEXT NOT NULL,              -- CloudMedia | Footage | Gap
  fetched_ms  INTEGER NOT NULL,
  UNIQUE (device_id, kind, start_ms, end_ms)
);

CREATE TRIGGER ring_events_no_update BEFORE UPDATE ON ring_events
  BEGIN SELECT RAISE(ABORT, 'ring_events are append-only'); END;
CREATE TRIGGER ring_events_no_delete BEFORE DELETE ON ring_events
  BEGIN SELECT RAISE(ABORT, 'ring_events are append-only'); END;
CREATE TRIGGER clock_checks_no_update BEFORE UPDATE ON clock_checks
  BEGIN SELECT RAISE(ABORT, 'clock_checks are append-only'); END;
CREATE TRIGGER clock_checks_no_delete BEFORE DELETE ON clock_checks
  BEGIN SELECT RAISE(ABORT, 'clock_checks are append-only'); END;
CREATE TRIGGER manifests_no_update BEFORE UPDATE ON manifests
  BEGIN SELECT RAISE(ABORT, 'manifests are append-only'); END;
CREATE TRIGGER manifests_no_delete BEFORE DELETE ON manifests
  BEGIN SELECT RAISE(ABORT, 'manifests are append-only'); END;

-- Revision 2: one row per classified Ring clip, so "no barking found" is recorded too.
CREATE TABLE clip_scans (
  file_id       INTEGER PRIMARY KEY REFERENCES files(id),
  scanned_ms    INTEGER NOT NULL,
  frames        INTEGER NOT NULL,
  hot_frames    INTEGER NOT NULL,
  segments      INTEGER NOT NULL,
  peak_score    REAL NOT NULL,
  model_sha256  TEXT NOT NULL,
  threshold     REAL NOT NULL,
  audio_s       REAL NOT NULL
);

-- Phase 3B: per-bark features and the assisted grouping of barks into voices (classify/voices.py).
CREATE TABLE voices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,   -- never reused, never renumbered
  name        TEXT,                                -- the owner's label, for example "big dog, deep bark"
  merged_into INTEGER REFERENCES voices(id),       -- set when the owner merged this voice into another
  n_barks     INTEGER NOT NULL DEFAULT 0,          -- barks of episodes that are not rejected
  summary_json TEXT,                               -- median f0, centroid, duration, interval (display only)
  created_ms  INTEGER NOT NULL,
  updated_ms  INTEGER NOT NULL
);

CREATE TABLE bark_features (
  id              INTEGER PRIMARY KEY,
  detection_id    INTEGER NOT NULL REFERENCES detections(id),
  device_id       INTEGER REFERENCES devices(id),
  onset_ms        INTEGER NOT NULL,                -- wall clock, start of the bark
  dur_ms          INTEGER NOT NULL,
  f0_hz           REAL,                            -- null when the bark has no clear pitch
  centroid_hz     REAL,
  rolloff_hz      REAL,
  ibi_ms          REAL,                            -- time since the previous bark of the same detection, null for the first
  snr_db          REAL,
  usable          INTEGER NOT NULL DEFAULT 1,      -- 0: too quiet or too short to group
  feature_version INTEGER NOT NULL,
  feat            BLOB NOT NULL,                   -- float32 vector (voices.N_FEAT numbers)
  emb             BLOB,                            -- float32 YAMNet embedding (1024 numbers), null when not computed
  voice_id        INTEGER REFERENCES voices(id),   -- null: not grouped (shown as "unassigned")
  voice_source    TEXT,                            -- auto | owner (owner-assigned barks are never moved by the program)
  voice_dist      REAL,
  voice_conf      REAL,
  created_ms      INTEGER NOT NULL
);
CREATE INDEX bark_features_detection ON bark_features (detection_id);
CREATE INDEX bark_features_voice ON bark_features (voice_id);
CREATE INDEX bark_features_time ON bark_features (onset_ms);

CREATE TABLE voice_events (                        -- what the owner did to the grouping, in order
  id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, action TEXT NOT NULL, voice_id INTEGER, detail_json TEXT
);

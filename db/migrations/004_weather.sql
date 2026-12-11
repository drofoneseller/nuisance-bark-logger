-- Hourly weather for the History view (src/daemon/weather.mjs). Model values for the area from a public weather
-- service, not measurements at the microphone. Display only: never part of the evidence or the report manifest.
CREATE TABLE weather_hours (
  hour_ms    INTEGER PRIMARY KEY,   -- start of the hour, wall clock (UTC ms)
  temp_c     REAL,
  precip_mm  REAL,                  -- rain plus melted snow in that hour
  cloud_pct  REAL,
  wind_kmh   REAL,
  code       INTEGER,               -- WMO weather code
  source     TEXT NOT NULL,
  fetched_ms INTEGER NOT NULL
);

CREATE TABLE sample_rollups (
  station_id INTEGER NOT NULL REFERENCES stations(id),
  hour_ts INTEGER NOT NULL,
  n INTEGER NOT NULL,
  cpu_avg REAL, cpu_max REAL,
  temp_avg REAL, temp_max REAL,
  uptime_max INTEGER,
  earnapp_active_n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (station_id, hour_ts)
);
CREATE INDEX idx_samples_ts ON samples(ts);

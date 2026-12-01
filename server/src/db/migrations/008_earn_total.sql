-- Update 2: earned_total on snapshots, hourly earning checkpoints, withdraw events, idle_cycles setting.
ALTER TABLE earn_snapshots ADD COLUMN earned_total REAL;

CREATE TABLE IF NOT EXISTS earn_checkpoints (
  uuid TEXT NOT NULL,
  hour_ts INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  earned REAL,
  earned_total REAL,
  PRIMARY KEY (uuid, hour_ts)
);

CREATE TABLE IF NOT EXISTS earn_withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL,
  ts INTEGER NOT NULL,
  earned_before REAL NOT NULL,
  earned_after REAL NOT NULL,
  earned_total REAL
);
CREATE INDEX IF NOT EXISTS idx_earn_withdrawals_uuid_ts ON earn_withdrawals(uuid, ts);

INSERT OR IGNORE INTO settings(key, value)
  SELECT 'idle_cycles', CAST(MIN(24, MAX(1, (CAST(value AS INTEGER) + 59) / 60)) AS TEXT)
  FROM settings WHERE key = 'idle_threshold_min';
DELETE FROM settings WHERE key = 'idle_threshold_min';

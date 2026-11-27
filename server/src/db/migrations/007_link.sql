-- Network mode (wifi backup detection), see addendum plan task 19.
CREATE TABLE IF NOT EXISTS station_link (
  station_id INTEGER PRIMARY KEY REFERENCES stations(id),
  ts INTEGER NOT NULL,
  mode TEXT NOT NULL,
  ssid TEXT,
  primary_ssid TEXT,
  backup_ssid TEXT,
  default_iface TEXT,
  reason TEXT,
  since_ts INTEGER NOT NULL,
  link_json TEXT
);
CREATE TABLE IF NOT EXISTS link_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id INTEGER NOT NULL REFERENCES stations(id),
  from_ts INTEGER NOT NULL,
  to_ts INTEGER,
  mode TEXT NOT NULL,
  ssid TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_link_history_station ON link_history(station_id, from_ts);

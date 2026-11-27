CREATE TABLE stations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  earnapp_uuid TEXT,
  token_hash TEXT NOT NULL,
  group_name TEXT,
  auto_repair INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE samples (
  station_id INTEGER NOT NULL REFERENCES stations(id),
  ts INTEGER NOT NULL,
  cpu_pct REAL, temp_c REAL, uptime_s INTEGER,
  local_ip TEXT, public_ip TEXT,
  earnapp_active INTEGER, earnapp_since_s INTEGER,
  PRIMARY KEY (station_id, ts)
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id INTEGER NOT NULL REFERENCES stations(id),
  ts INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT
);
CREATE INDEX idx_events_station_ts ON events(station_id, ts);
CREATE TABLE ip_history (
  station_id INTEGER NOT NULL REFERENCES stations(id),
  ip TEXT NOT NULL, from_ts INTEGER NOT NULL, to_ts INTEGER
);
CREATE TABLE earn_snapshots (
  uuid TEXT NOT NULL, ts INTEGER NOT NULL,
  earned REAL, uptime_ms INTEGER, ips_json TEXT,
  PRIMARY KEY (uuid, ts)
);
CREATE TABLE outages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id INTEGER NOT NULL REFERENCES stations(id),
  from_ts INTEGER NOT NULL, to_ts INTEGER, cause TEXT, evidence_json TEXT
);
CREATE TABLE commands (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL,
  target_count INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT
);
CREATE TABLE command_results (
  command_id TEXT NOT NULL REFERENCES commands(id),
  station_id INTEGER NOT NULL REFERENCES stations(id),
  exit_code INTEGER, stdout TEXT, stderr TEXT, timed_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (command_id, station_id)
);
CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL, action TEXT NOT NULL, detail_json TEXT
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);

-- Update 2: EarnApp uuid history per station (reinstall = new uuid) + maintenance mode column (used by U5).
CREATE TABLE IF NOT EXISTS station_uuid_history (
  station_id INTEGER NOT NULL REFERENCES stations(id),
  uuid TEXT NOT NULL,
  from_ts INTEGER NOT NULL,
  to_ts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_station_uuid_history_station ON station_uuid_history(station_id, from_ts);
CREATE INDEX IF NOT EXISTS idx_station_uuid_history_uuid ON station_uuid_history(uuid);

INSERT INTO station_uuid_history(station_id, uuid, from_ts, to_ts)
  SELECT id, earnapp_uuid, CAST(strftime('%s','now') AS INTEGER) * 1000, NULL
  FROM stations WHERE earnapp_uuid IS NOT NULL;

ALTER TABLE stations ADD COLUMN maintenance_until INTEGER;

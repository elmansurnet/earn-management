CREATE INDEX idx_ip_history_station_from ON ip_history(station_id, from_ts);
CREATE INDEX idx_outages_station_from ON outages(station_id, from_ts);
CREATE INDEX idx_audit_ts ON audit(ts);

ALTER TABLE commands ADD COLUMN targets_json TEXT;
ALTER TABLE commands ADD COLUMN source TEXT;
ALTER TABLE command_results ADD COLUMN ts INTEGER;
ALTER TABLE command_results ADD COLUMN error TEXT;
CREATE INDEX idx_commands_ts ON commands(ts);

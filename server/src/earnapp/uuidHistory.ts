import type { Database } from 'better-sqlite3';
import { writeAudit } from '../audit.js';

/** All EarnApp uuids a station has ever had, newest first (the current mapping is always included). */
export function stationUuids(db: Database, stationId: number): string[] {
  const hist = (db.prepare('SELECT uuid FROM station_uuid_history WHERE station_id = ? ORDER BY from_ts DESC, rowid DESC').all(stationId) as { uuid: string }[])
    .map((r) => r.uuid);
  const cur = (db.prepare('SELECT earnapp_uuid u FROM stations WHERE id = ?').get(stationId) as { u: string | null } | undefined)?.u;
  const out = [...new Set(hist)];
  if (cur && !out.includes(cur)) out.unshift(cur);
  return out;
}

/**
 * Map a station to `uuid`. Returns true when the mapping changed. A null uuid never erases the
 * mapping. On change: closes the open history row, opens a new one, updates stations.earnapp_uuid,
 * writes audit `station_uuid_changed` and an event `uuid_changed` (one transaction). When the uuid
 * is unchanged but no open history row exists (legacy/direct insert), one is opened silently.
 */
export function setStationUuid(db: Database, stationId: number, uuid: string | null, ts: number): boolean {
  if (!uuid) return false;
  return db.transaction((): boolean => {
    const row = db.prepare('SELECT earnapp_uuid u FROM stations WHERE id = ?').get(stationId) as { u: string | null } | undefined;
    if (!row) return false;
    // Another station already owns this uuid (cloned image / buggy agent): keep the previous mapping.
    // Audit is throttled: one `station_uuid_conflict` per (station, uuid) per hour. No UNIQUE index
    // (existing DBs may hold duplicates).
    if (row.u !== uuid && db.prepare('SELECT 1 FROM stations WHERE earnapp_uuid = ? AND id != ?').get(uuid, stationId)) {
      const name = (db.prepare('SELECT name FROM stations WHERE id = ?').get(stationId) as { name: string }).name;
      const recent = db.prepare(
        "SELECT 1 FROM audit WHERE action = 'station_uuid_conflict' AND ts >= ? AND json_extract(detail_json, '$.stationId') = ? AND json_extract(detail_json, '$.uuid') = ? LIMIT 1")
        .get(Date.now() - 3_600_000, stationId, uuid);
      if (!recent) writeAudit(db, { action: 'station_uuid_conflict', detail: { stationId, station: name, uuid } });
      return false;
    }
    const open = db.prepare('SELECT uuid FROM station_uuid_history WHERE station_id = ? AND to_ts IS NULL').all(stationId) as { uuid: string }[];
    const close = (): void => { db.prepare('UPDATE station_uuid_history SET to_ts = ? WHERE station_id = ? AND to_ts IS NULL').run(ts, stationId); };
    const openRow = (): void => { db.prepare('INSERT INTO station_uuid_history(station_id, uuid, from_ts) VALUES (?,?,?)').run(stationId, uuid, ts); };
    if (row.u === uuid) {
      if (!open.some((o) => o.uuid === uuid)) { close(); openRow(); }
      return false;
    }
    // Previous mapping predates the history table (direct insert): record it so its earnings stay attributable.
    if (row.u && !open.some((o) => o.uuid === row.u)) {
      db.prepare('INSERT INTO station_uuid_history(station_id, uuid, from_ts) VALUES (?,?,0)').run(stationId, row.u);
    }
    close();
    openRow();
    db.prepare('UPDATE stations SET earnapp_uuid = ? WHERE id = ?').run(uuid, stationId);
    if (row.u) { // a first mapping (previously unmapped) is not a "change": no event/audit noise
      db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (?,?,?,?)').run(stationId, ts, 'uuid_changed', `${row.u}→${uuid}`);
      writeAudit(db, { action: 'station_uuid_changed', detail: { stationId, from: row.u, to: uuid } });
    }
    return true;
  })();
}

import type { Database } from 'better-sqlite3';
import type { Status } from '../status.js';
import type { EventKind } from '../protocol.js';
import { diagnose, WINDOW_AFTER_MS, WINDOW_BEFORE_MS } from './cause.js';

/** Open an outage on first disconnected/offline status, close it on recovery. Idempotent. */
export function recordTransition(db: Database, stationId: number, newStatus: Status, now: number, uptimeResets = false, fromTs = now, staleDashboard = false): void {
  const open = db.prepare('SELECT id, kind FROM outages WHERE station_id=? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1').get(stationId) as { id: number; kind: string | null } | undefined;
  if (newStatus === 'earning' || newStatus === 'idle') {
    // With stale dashboard data only an offline outage may be closed; a disconnected one needs fresh data.
    if (open && !(staleDashboard && open.kind !== 'offline')) closeOutage(db, stationId, open.id, now);
    return;
  }
  if (open) return;
  const events = db.prepare('SELECT ts, kind FROM events WHERE station_id=? AND ts BETWEEN ? AND ? ORDER BY ts')
    .all(stationId, fromTs - WINDOW_BEFORE_MS, fromTs + WINDOW_AFTER_MS) as { ts: number; kind: EventKind }[];
  const { cause, evidence } = diagnose(events, uptimeResets, fromTs);
  db.prepare('INSERT INTO outages(station_id, from_ts, to_ts, cause, evidence_json, kind) VALUES (?,?,NULL,?,?,?)')
    .run(stationId, fromTs, cause, JSON.stringify(evidence), newStatus);
}

/** Close an outage and re-diagnose it: a reboot only shows once the first post-outage sample exists. */
function closeOutage(db: Database, stationId: number, id: number, now: number): void {
  const o = db.prepare('SELECT from_ts f FROM outages WHERE id=?').get(id) as { f: number };
  const before = db.prepare('SELECT uptime_s u FROM samples WHERE station_id=? AND ts<=? ORDER BY ts DESC LIMIT 1').get(stationId, o.f) as { u: number | null } | undefined;
  const after = db.prepare('SELECT uptime_s u FROM samples WHERE station_id=? AND ts>? ORDER BY ts ASC LIMIT 1').get(stationId, o.f) as { u: number | null } | undefined;
  const resets = before?.u != null && after?.u != null && after.u < before.u;
  const events = db.prepare('SELECT ts, kind FROM events WHERE station_id=? AND ts BETWEEN ? AND ? ORDER BY ts')
    .all(stationId, o.f - WINDOW_BEFORE_MS, o.f + WINDOW_AFTER_MS) as { ts: number; kind: EventKind }[];
  const { cause, evidence } = diagnose(events, resets, o.f);
  db.prepare('UPDATE outages SET to_ts=?, cause=?, evidence_json=? WHERE id=?').run(now, cause, JSON.stringify(evidence), id);
}

import type { Database } from 'better-sqlite3';
import type { Status } from '../status.js';
import type { EventKind } from '../protocol.js';
import { diagnose, WINDOW_AFTER_MS, WINDOW_BEFORE_MS } from './cause.js';

/** Open an outage on first disconnected/offline status, close it on recovery. Idempotent. */
export function recordTransition(db: Database, stationId: number, newStatus: Status, now: number, uptimeResets = false): void {
  const open = db.prepare('SELECT id FROM outages WHERE station_id=? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1').get(stationId) as { id: number } | undefined;
  if (newStatus === 'earning' || newStatus === 'idle') {
    if (open) db.prepare('UPDATE outages SET to_ts=? WHERE station_id=? AND to_ts IS NULL').run(now, stationId);
    return;
  }
  if (open) return;
  const events = db.prepare('SELECT ts, kind FROM events WHERE station_id=? AND ts BETWEEN ? AND ? ORDER BY ts')
    .all(stationId, now - WINDOW_BEFORE_MS, now + WINDOW_AFTER_MS) as { ts: number; kind: EventKind }[];
  const { cause, evidence } = diagnose(events, uptimeResets, now);
  db.prepare('INSERT INTO outages(station_id, from_ts, to_ts, cause, evidence_json) VALUES (?,?,NULL,?,?)')
    .run(stationId, now, cause, JSON.stringify(evidence));
}

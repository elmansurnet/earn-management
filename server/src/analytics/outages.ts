import type { Database } from 'better-sqlite3';
import type { Status } from '../status.js';
import type { EventKind } from '../protocol.js';
import { diagnose, WINDOW_AFTER_MS, WINDOW_BEFORE_MS, type Cause } from './cause.js';

/**
 * Open an outage on first disconnected/offline status, close it on recovery. Idempotent.
 * While an outage stays open its cause is re-diagnosed on every call: agent events buffered
 * during the outage (e.g. link_down queued on the STB while the internet was down) only arrive
 * once the agent reconnects, long after the outage was opened with cause `unknown`.
 */
export function recordTransition(db: Database, stationId: number, newStatus: Status, now: number, uptimeResets = false, fromTs = now, staleDashboard = false): void {
  const open = db.prepare('SELECT id, kind, from_ts f, cause, evidence_json e FROM outages WHERE station_id=? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1')
    .get(stationId) as { id: number; kind: string | null; f: number; cause: Cause | null; e: string | null } | undefined;
  if (newStatus === 'earning' || newStatus === 'idle') {
    // With stale dashboard data only an offline outage may be closed; a disconnected one needs fresh data.
    if (open && !(staleDashboard && open.kind !== 'offline')) closeOutage(db, stationId, open.id, now);
    return;
  }
  if (open) {
    const { cause, evidence } = diagnoseAt(db, stationId, open.f, open.cause === 'reboot' || resetAround(db, stationId, open.f));
    const ev = JSON.stringify(evidence);
    if (cause !== open.cause || ev !== open.e) db.prepare('UPDATE outages SET cause=?, evidence_json=? WHERE id=?').run(cause, ev, open.id);
    return;
  }
  const { cause, evidence } = diagnoseAt(db, stationId, fromTs, uptimeResets);
  db.prepare('INSERT INTO outages(station_id, from_ts, to_ts, cause, evidence_json, kind) VALUES (?,?,NULL,?,?,?)')
    .run(stationId, fromTs, cause, JSON.stringify(evidence), newStatus);
}

function diagnoseAt(db: Database, stationId: number, from: number, resets: boolean) {
  const events = db.prepare('SELECT ts, kind FROM events WHERE station_id=? AND ts BETWEEN ? AND ? ORDER BY ts')
    .all(stationId, from - WINDOW_BEFORE_MS, from + WINDOW_AFTER_MS) as { ts: number; kind: EventKind }[];
  return diagnose(events, resets, from);
}

/** Uptime went down between the last sample at/before `from` and the first one after it (reboot). */
function resetAround(db: Database, stationId: number, from: number): boolean {
  const before = db.prepare('SELECT uptime_s u FROM samples WHERE station_id=? AND ts<=? ORDER BY ts DESC LIMIT 1').get(stationId, from) as { u: number | null } | undefined;
  const after = db.prepare('SELECT uptime_s u FROM samples WHERE station_id=? AND ts>? ORDER BY ts ASC LIMIT 1').get(stationId, from) as { u: number | null } | undefined;
  return before?.u != null && after?.u != null && after.u < before.u;
}

/** Close an outage and re-diagnose it: a reboot only shows once the first post-outage sample exists. */
function closeOutage(db: Database, stationId: number, id: number, now: number): void {
  const o = db.prepare('SELECT from_ts f FROM outages WHERE id=?').get(id) as { f: number };
  const { cause, evidence } = diagnoseAt(db, stationId, o.f, resetAround(db, stationId, o.f));
  db.prepare('UPDATE outages SET to_ts=?, cause=?, evidence_json=? WHERE id=?').run(now, cause, JSON.stringify(evidence), id);
}

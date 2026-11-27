import type { Database } from 'better-sqlite3';
import type { Link } from '../protocol.js';

export type LinkMode = 'primary' | 'backup_wifi' | 'failover' | 'tether' | 'wired' | 'unknown';

/** Link data older than this (age of the latest sample / link) is not trusted: shown as unknown. */
export const LINK_STALE_MS = 5 * 60_000;

/** Priority: backup_wifi > failover > tether > wired > primary > unknown (addendum "Kontrak data baru"). */
export function deriveLinkMode(link: Link | null | undefined): LinkMode {
  if (!link) return 'unknown';
  const w = link.wifiid;
  if (w) {
    if (w.backup_active) return 'backup_wifi';
    if (link.ssid && w.backup_ssid && link.ssid === w.backup_ssid && link.ssid !== w.primary_ssid) return 'backup_wifi';
    if (w.failover_active) return 'failover';
  }
  if (link.tether) return 'tether';
  if (!link.ssid && /^(eth|en)/.test(link.default_iface ?? '')) return 'wired';
  if (link.ssid || link.default_iface) return 'primary';
  return 'unknown';
}

export interface LinkChange { from: LinkMode | null; to: LinkMode; ssid: string | null }

/**
 * Stores the latest link of a station and keeps `link_history`. An older (backfilled) sample never
 * overwrites newer state. A mode change writes one server-side `link_mode` event ("from→to");
 * the very first sight only produces an event when it is not plain primary/unknown.
 * Returns the change (for notification) or null.
 */
export function recordLink(db: Database, stationId: number, ts: number, link: Link): LinkChange | null {
  const mode = deriveLinkMode(link);
  const cur = db.prepare('SELECT ts, mode, since_ts FROM station_link WHERE station_id=?').get(stationId) as
    { ts: number; mode: LinkMode; since_ts: number } | undefined;
  if (cur && ts < cur.ts) return null;
  const w = link.wifiid;
  const changed = !cur || cur.mode !== mode;
  const sinceTs = changed ? ts : cur!.since_ts;
  return db.transaction((): LinkChange | null => {
    db.prepare(`INSERT INTO station_link(station_id, ts, mode, ssid, primary_ssid, backup_ssid, default_iface, reason, since_ts, link_json)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(station_id) DO UPDATE SET ts=excluded.ts, mode=excluded.mode, ssid=excluded.ssid, primary_ssid=excluded.primary_ssid,
        backup_ssid=excluded.backup_ssid, default_iface=excluded.default_iface, reason=excluded.reason, since_ts=excluded.since_ts, link_json=excluded.link_json`)
      .run(stationId, ts, mode, link.ssid, w?.primary_ssid ?? null, w?.backup_ssid ?? null, link.default_iface, w?.reason ?? null, sinceTs, JSON.stringify(link));
    if (!changed) return null;
    db.prepare('UPDATE link_history SET to_ts=? WHERE station_id=? AND to_ts IS NULL').run(ts, stationId);
    db.prepare('INSERT INTO link_history(station_id, from_ts, to_ts, mode, ssid, reason) VALUES (?,?,NULL,?,?,?)')
      .run(stationId, ts, mode, link.ssid, w?.reason ?? null);
    if (cur || (mode !== 'primary' && mode !== 'unknown')) {
      db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (?,?,?,?)')
        .run(stationId, ts, 'link_mode', `${cur?.mode ?? 'unknown'}→${mode}`);
    }
    return { from: cur?.mode ?? null, to: mode, ssid: link.ssid };
  })();
}

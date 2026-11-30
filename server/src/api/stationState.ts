import type { Database } from 'better-sqlite3';
import { deriveStatus, OFFLINE_AFTER_MS, type Status } from '../status.js';
import type { Cause } from '../analytics/cause.js';
import { isIdle } from '../analytics/earnings.js';

export interface SampleRow {
  ts: number; cpu_pct: number | null; temp_c: number | null; uptime_s: number | null;
  local_ip: string | null; public_ip: string | null; earnapp_active: number | null;
}

export interface StationState {
  id: number;
  name: string;
  uuid: string | null;
  group: string | null;
  autoRepair: boolean;
  last: SampleRow | null;
  status: Status;
  /** Latest dashboard uptime (ms), if the station has a snapshot. */
  earnappUptimeMs: number | null;
  /** Uptime went down between the two latest samples. */
  uptimeResets: boolean;
  /** Outage start to use when opening an outage now (offline: last sample + 60 s). */
  fromTs: number;
  openOutage: { from: number; cause: Cause | null } | null;
  /** End of the maintenance window (epoch ms) while it is still in the future, else null. */
  maintenanceUntil: number | null;
}

/**
 * The two latest dashboard uptimes usable as evidence for `disconnected` (spec §6.2). A snapshot
 * taken while the station was offline (e.g. a site-wide internet outage: the VPS still sees every
 * device at uptime 0) says nothing about EarnApp after the link returns, so only snapshots taken
 * after the end of the station's latest offline outage count; while one is open, none do.
 * Fewer than two usable snapshots means "no dashboard evidence" (deriveStatus needs two zeros).
 */
export function dashEvidence(sn: { ts: number; uptime_ms: number | null }[], lastOffline: { t: number | null } | undefined): number[] {
  const cutoff = lastOffline === undefined ? -Infinity : lastOffline.t ?? Infinity;
  return sn.slice(0, 2).filter((r) => r.ts > cutoff).map((r) => r.uptime_ms ?? -1);
}

/**
 * Status of every station in `stations` (dashboard-only devices are not included), derived
 * exactly like the poller does (spec §6.2). `fresh` = the latest dashboard poll succeeded;
 * stale dashboard data is not used for the "uptime 0 twice" rule.
 */
export function loadStationStates(db: Database, now: number, idleCycles: number, fresh: boolean): StationState[] {
  const stations = db.prepare('SELECT id, name, earnapp_uuid u, group_name g, auto_repair a, maintenance_until m FROM stations ORDER BY name').all() as
    { id: number; name: string; u: string | null; g: string | null; a: number; m: number | null }[];
  const samples = db.prepare('SELECT ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active FROM samples WHERE station_id=? ORDER BY ts DESC LIMIT 2');
  // Bounded: only the latest snapshots are needed (uptime evidence for `disconnected`).
  const snaps = db.prepare('SELECT ts, uptime_ms FROM earn_snapshots WHERE uuid=? AND ts >= ? ORDER BY ts DESC LIMIT 2');
  const outage = db.prepare('SELECT from_ts f, cause c FROM outages WHERE station_id=? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1');
  // Outages never overlap per station, so the latest offline outage also has the latest end.
  const lastOffline = db.prepare("SELECT to_ts t FROM outages WHERE station_id=? AND kind='offline' ORDER BY from_ts DESC LIMIT 1");
  return stations.map((st) => {
    const [last, prev] = samples.all(st.id) as SampleRow[];
    const sn = st.u ? (snaps.all(st.u, now - 24 * 3_600_000) as { ts: number; uptime_ms: number | null }[]) : [];
    const idle = st.u ? isIdle(db, [st.u], idleCycles, now) : false;
    const status = deriveStatus({
      now, lastSampleTs: last?.ts ?? null, earnappActive: !!last?.earnapp_active,
      dashUptimeMs: fresh ? dashEvidence(sn, lastOffline.get(st.id) as { t: number | null } | undefined) : [],
      idle,
    });
    const o = outage.get(st.id) as { f: number; c: Cause | null } | undefined;
    return {
      id: st.id, name: st.name, uuid: st.u, group: st.g, autoRepair: st.a === 1,
      last: last ?? null, status,
      earnappUptimeMs: sn[0]?.uptime_ms ?? null,
      uptimeResets: !!last && !!prev && last.uptime_s != null && prev.uptime_s != null && last.uptime_s < prev.uptime_s,
      fromTs: status === 'offline' && last ? Math.min(now, last.ts + OFFLINE_AFTER_MS) : now,
      openOutage: o ? { from: o.f, cause: o.c } : null,
      maintenanceUntil: st.m != null && st.m > now ? st.m : null,
    };
  });
}

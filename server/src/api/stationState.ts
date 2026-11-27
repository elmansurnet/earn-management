import type { Database } from 'better-sqlite3';
import { deriveStatus, OFFLINE_AFTER_MS, type Status } from '../status.js';
import type { Cause } from '../analytics/cause.js';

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
}

/**
 * Status of every station in `stations` (dashboard-only devices are not included), derived
 * exactly like the poller does (spec §6.2). `fresh` = the latest dashboard poll succeeded;
 * stale dashboard data is not used for the "uptime 0 twice" rule.
 */
export function loadStationStates(db: Database, now: number, idleThresholdMs: number, fresh: boolean): StationState[] {
  const stations = db.prepare('SELECT id, name, earnapp_uuid u, group_name g, auto_repair a FROM stations ORDER BY name').all() as
    { id: number; name: string; u: string | null; g: string | null; a: number }[];
  const samples = db.prepare('SELECT ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active FROM samples WHERE station_id=? ORDER BY ts DESC LIMIT 2');
  // Bounded: only the snapshots needed to measure "earned unchanged" beyond the idle threshold.
  const snaps = db.prepare('SELECT ts, earned, uptime_ms FROM earn_snapshots WHERE uuid=? AND ts >= ? ORDER BY ts DESC');
  const outage = db.prepare('SELECT from_ts f, cause c FROM outages WHERE station_id=? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1');
  return stations.map((st) => {
    const [last, prev] = samples.all(st.id) as SampleRow[];
    const sn = st.u ? (snaps.all(st.u, now - idleThresholdMs - 24 * 3_600_000) as { ts: number; earned: number | null; uptime_ms: number | null }[]) : [];
    let since = 0;
    if (sn.length) {
      let oldest = sn[0]!.ts;
      for (const r of sn) { if (r.earned !== sn[0]!.earned) break; oldest = r.ts; }
      since = sn[0]!.ts - oldest;
    }
    const status = deriveStatus({
      now, lastSampleTs: last?.ts ?? null, earnappActive: !!last?.earnapp_active,
      dashUptimeMs: fresh ? sn.slice(0, 2).map((r) => r.uptime_ms ?? -1) : [],
      earnedUnchangedMs: since, idleThresholdMs,
    });
    const o = outage.get(st.id) as { f: number; c: Cause | null } | undefined;
    return {
      id: st.id, name: st.name, uuid: st.u, group: st.g, autoRepair: st.a === 1,
      last: last ?? null, status,
      earnappUptimeMs: sn[0]?.uptime_ms ?? null,
      uptimeResets: !!last && !!prev && last.uptime_s != null && prev.uptime_s != null && last.uptime_s < prev.uptime_s,
      fromTs: status === 'offline' && last ? Math.min(now, last.ts + OFFLINE_AFTER_MS) : now,
      openOutage: o ? { from: o.f, cause: o.c } : null,
    };
  });
}

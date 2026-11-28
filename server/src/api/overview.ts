import type { Database } from 'better-sqlite3';
import { attributeEarnings, findSharedIps, type Delta, type IpSpan } from '../analytics/ipStats.js';
import type { Outcome } from '../repair/ladder.js';
import type { SettingsService } from './settings.js';
import { loadStationStates, type StationState } from './stationState.js';
import { LINK_STALE_MS, type LinkMode } from '../analytics/linkMode.js';
import type { AttentionItem, LinkWarning, Overview, StationDetail, StationRow } from './types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Mutable runtime info shared between wiring and the API. */
export interface RuntimeState {
  /** Dashboard devices without a station mapping, from the latest poll. */
  unmapped: number;
  /** Latest auto-repair outcome per station while it is unhealthy. */
  repair: Map<string, Outcome>;
}

type Snap = { uuid: string; ts: number; earned: number | null };

/** Consecutive positive `earned` increases per device (drops, e.g. after a payout, are ignored). */
function deltas(snaps: Snap[]): Delta[] {
  const out: Delta[] = [];
  for (let i = 1; i < snaps.length; i++) {
    const a = snaps[i - 1]!, b = snaps[i]!;
    if (a.uuid !== b.uuid || a.earned == null || b.earned == null) continue;
    const d = b.earned - a.earned;
    if (d > 0) out.push({ uuid: b.uuid, from: a.ts, to: b.ts, delta: d });
  }
  return out;
}

/** Snapshots of the last 7 days (idx_earn_snapshots_ts); sorted per device in JS, so SQLite never scans the whole PK. */
export const OVERVIEW_SNAPSHOT_SQL = 'SELECT uuid, ts, earned FROM earn_snapshots WHERE ts >= ?';
const byUuidTs = (a: Snap, b: Snap) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : a.ts - b.ts);

const localMidnight = (now: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
const round = (n: number) => Math.round(n * 1e6) / 1e6;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

interface LinkInfo { mode: LinkMode; ssid: string | null; since: number; reason: string | null }

/**
 * Current link info per station name. Anything not backed by a fresh sample (last sample or last
 * link older than 5 minutes, e.g. an offline station) is left out, i.e. treated as `unknown`.
 */
function loadLinks(db: Database, states: StationState[], now: number): Map<string, LinkInfo> {
  const all = db.prepare('SELECT station_id id, ts, mode, ssid, reason, since_ts FROM station_link').all() as
    { id: number; ts: number; mode: LinkMode; ssid: string | null; reason: string | null; since_ts: number }[];
  const byId = new Map(all.map((r) => [r.id, r]));
  const out = new Map<string, LinkInfo>();
  for (const s of states) {
    const l = byId.get(s.id);
    if (!l || !s.last || now - s.last.ts > LINK_STALE_MS || now - l.ts > LINK_STALE_MS) continue;
    out.set(s.name, { mode: l.mode, ssid: l.ssid, since: l.since_ts, reason: l.reason });
  }
  return out;
}

function rows(states: StationState[], earned24h: Map<string, number>, shared: Set<string>, links: Map<string, LinkInfo>): StationRow[] {
  return states.map((s) => {
    const link = links.get(s.name);
    const row: StationRow = {
      name: s.name, status: s.status,
      cpuPct: s.last?.cpu_pct ?? null, tempC: s.last?.temp_c ?? null, uptimeS: s.last?.uptime_s ?? null,
      earnappUptimeMs: s.earnappUptimeMs,
      localIp: s.last?.local_ip ?? null, publicIp: s.last?.public_ip ?? null,
      earned24h: round(s.uuid ? earned24h.get(s.uuid) ?? 0 : 0),
      sharedIp: shared.has(s.name),
      autoRepair: s.autoRepair,
      linkMode: link?.mode ?? 'unknown', linkSsid: link?.ssid ?? null, linkSince: link?.since ?? null,
    };
    if ((s.status === 'disconnected' || s.status === 'offline') && s.openOutage?.cause) row.cause = s.openOutage.cause;
    if (s.group) row.group = s.group;
    return row;
  });
}

export function buildOverview(db: Database, settings: SettingsService, state: RuntimeState, now: number): Overview {
  const session = settings.session();
  const states = loadStationStates(db, now, settings.idleThresholdMs(), session.status === 'valid');

  const snaps = (db.prepare(OVERVIEW_SNAPSHOT_SQL).all(now - 7 * DAY) as Snap[]).sort(byUuidTs);
  const all = deltas(snaps);
  const earned24h = new Map<string, number>();
  let earnedToday = 0;
  const midnight = localMidnight(now);
  for (const d of all) {
    if (d.from >= now - DAY) earned24h.set(d.uuid, (earned24h.get(d.uuid) ?? 0) + d.delta);
    if (d.from >= midnight) earnedToday += d.delta;
  }

  const spans = db.prepare(`SELECT s.earnapp_uuid u, h.ip, h.from_ts f, h.to_ts t FROM ip_history h JOIN stations s ON s.id = h.station_id
    WHERE s.earnapp_uuid IS NOT NULL AND (h.to_ts IS NULL OR h.to_ts >= ?) ORDER BY h.from_ts`).all(now - 7 * DAY) as { u: string; ip: string; f: number; t: number | null }[];
  const timeline = new Map<string, IpSpan[]>();
  for (const s of spans) { const l = timeline.get(s.u) ?? []; l.push({ ip: s.ip, from: s.f, to: s.t }); timeline.set(s.u, l); }
  const ipRanking = [...attributeEarnings(all, timeline)].map(([ip, e]) => ({ ip, earned7d: round(e) }))
    .sort((a, b) => b.earned7d - a.earned7d).slice(0, 100);

  const online = states.filter((s) => s.status !== 'offline');
  const sharedMap = findSharedIps(online.map((s) => ({ station: s.name, ip: s.last?.public_ip ?? null })));
  const sharedIps = [...sharedMap].map(([ip, stations]) => ({ ip, stations: [...stations].sort() })).sort((a, b) => a.ip.localeCompare(b.ip));
  const sharedNames = new Set(sharedIps.flatMap((s) => s.stations));

  const attention: AttentionItem[] = states
    .filter((s): s is StationState & { status: 'disconnected' | 'offline' } => s.status === 'disconnected' || s.status === 'offline')
    .map((s) => {
      const item: AttentionItem = {
        name: s.name, status: s.status,
        since: s.openOutage?.from ?? null,
        durationMs: s.openOutage ? Math.max(0, now - s.openOutage.from) : null,
        repair: { auto: settings.isAutoRepair(s.name) && !settings.killSwitch() },
      };
      if (s.openOutage?.cause) item.cause = s.openOutage.cause;
      const r = state.repair.get(s.name);
      if (r) item.repair.state = r;
      return item;
    })
    .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0));

  const links = loadLinks(db, states, now);
  const warnings: LinkWarning[] = [];
  for (const [name, l] of links) {
    if (l.mode === 'backup_wifi' || l.mode === 'failover') warnings.push({ name, kind: l.mode, since: l.since, ssid: l.ssid, reason: l.reason });
  }
  warnings.sort((a, b) => a.since - b.since || a.name.localeCompare(b.name));
  const withDash = states.filter((s) => s.earnappUptimeMs !== null).map((s) => s.earnappUptimeMs!);
  return {
    ts: now,
    kpis: {
      online: online.length,
      total: states.length,
      earnedToday: round(earnedToday),
      avgEarnappUptimeMs: Math.round(avg(withDash)),
      avgStbUptimeS: Math.round(avg(online.filter((s) => s.last?.uptime_s != null).map((s) => s.last!.uptime_s!))),
      idle: states.filter((s) => s.status === 'idle').length,
      sharedIpCount: sharedIps.length,
      backupCount: warnings.filter((w) => w.kind === 'backup_wifi').length,
    },
    stations: rows(states, earned24h, sharedNames, links),
    unmapped: state.unmapped,
    attention,
    ipRanking,
    sharedIps,
    session,
    warnings,
  };
}

/** Detail page for one station, or null when unknown. */
export function buildStationDetail(db: Database, settings: SettingsService, state: RuntimeState, name: string, now: number): StationDetail | null {
  const id = (db.prepare('SELECT id FROM stations WHERE name=?').get(name) as { id: number } | undefined)?.id;
  if (id === undefined) return null;
  // Only this station's row: no 7-day snapshot scan / IP attribution for every device.
  const states = loadStationStates(db, now, settings.idleThresholdMs(), settings.session().status === 'valid');
  const me = states.find((s) => s.name === name)!;
  const earned24h = new Map<string, number>();
  if (me.uuid) {
    const mine = db.prepare('SELECT uuid, ts, earned FROM earn_snapshots WHERE uuid = ? AND ts >= ? ORDER BY ts').all(me.uuid, now - 2 * DAY) as Snap[];
    for (const d of deltas(mine)) if (d.from >= now - DAY) earned24h.set(d.uuid, (earned24h.get(d.uuid) ?? 0) + d.delta);
  }
  const online = states.filter((s) => s.status !== 'offline');
  const shared = new Set([...findSharedIps(online.map((s) => ({ station: s.name, ip: s.last?.public_ip ?? null })))].flatMap(([, st]) => [...st]));
  const station = rows([me], earned24h, shared, loadLinks(db, [me], now))[0]!;
  const samples = (db.prepare('SELECT ts, cpu_pct, temp_c, uptime_s, earnapp_active FROM samples WHERE station_id=? AND ts >= ? ORDER BY ts').all(id, now - DAY) as
    { ts: number; cpu_pct: number | null; temp_c: number | null; uptime_s: number | null; earnapp_active: number | null }[])
    .map((r) => ({ ts: r.ts, cpuPct: r.cpu_pct, tempC: r.temp_c, uptimeS: r.uptime_s, earnappActive: r.earnapp_active === 1 }));
  const ipHistory = (db.prepare('SELECT ip, from_ts f, to_ts t FROM ip_history WHERE station_id=? ORDER BY from_ts DESC LIMIT 200').all(id) as { ip: string; f: number; t: number | null }[])
    .map((r) => ({ ip: r.ip, from: r.f, to: r.t }));
  const outages = (db.prepare('SELECT from_ts f, to_ts t, cause, kind, evidence_json e FROM outages WHERE station_id=? ORDER BY from_ts DESC LIMIT 200').all(id) as
    { f: number; t: number | null; cause: string | null; kind: string | null; e: string | null }[])
    .map((r) => {
      let evidence: { ts: number; kind: string }[] = [];
      try { evidence = JSON.parse(r.e ?? '[]'); } catch { /* keep empty */ }
      return { from: r.f, to: r.t, cause: r.cause, kind: r.kind, evidence } as StationDetail['outages'][number];
    });
  const events = db.prepare('SELECT ts, kind, detail FROM events WHERE station_id=? AND ts >= ? ORDER BY ts DESC LIMIT 500').all(id, now - DAY) as StationDetail['events'];
  const linkHistory = (db.prepare('SELECT from_ts f, to_ts t, mode, ssid, reason FROM link_history WHERE station_id=? ORDER BY from_ts DESC LIMIT 200').all(id) as
    { f: number; t: number | null; mode: LinkMode; ssid: string | null; reason: string | null }[])
    .map((r) => ({ from: r.f, to: r.t, mode: r.mode, ssid: r.ssid, reason: r.reason }));
  // Configuration, not live state: shown even when the link report is older than 5 minutes.
  const ssids = db.prepare('SELECT primary_ssid p, backup_ssid b FROM station_link WHERE station_id=?').get(id) as { p: string | null; b: string | null } | undefined;
  return { station, samples, ipHistory, outages, events, linkHistory, primarySsid: ssids?.p ?? null, backupSsid: ssids?.b ?? null };
}

import type { Database } from 'better-sqlite3';
import { ChromeCdpProvider, ManualCookieProvider, type EarnappDevice, type SessionHealth, type SessionProvider } from './earnapp/session.js';
import { TelegramClient, type FetchLike } from './alerts/telegram.js';
import { dispatch, type DispatchDeps } from './commands/dispatcher.js';
import { recordTransition } from './analytics/outages.js';
import type { Status } from './status.js';
import type { Cause } from './analytics/cause.js';
import type { Outcome, Preset, RepairMode } from './repair/ladder.js';
import type { Audit } from './audit.js';
import type { SettingsService } from './api/settings.js';
import type { RuntimeState } from './api/overview.js';
import { loadStationStates } from './api/stationState.js';
import type { LiveMessage } from './api/types.js';
import { dayStartTs } from './analytics/dayBoundary.js';
import { earnedBetween } from './analytics/earnings.js';
import { stationUuids } from './earnapp/uuidHistory.js';

/** The server runs on the host; Docker publishes CDP on host loopback only (deploy/docker-compose.yml). */
export const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';

/**
 * Daily Telegram summary (08:00): earnings of the COMPLETED day, previous day boundary -> latest boundary
 * (e.g. yesterday 07:15 -> today 07:15), plus online/total. Checkpoints after the latest boundary never count.
 */
export function dailySummaryData(
  db: Database, settings: SettingsService, o: { kpis: { online: number; total: number } }, now: number,
): { earnedYesterday: number; dayStart: string; online: number; total: number } {
  const latest = dayStartTs(now, settings.dayStart(), settings.tz());
  const prev = dayStartTs(latest - 1, settings.dayStart(), settings.tz());
  // Every uuid in every station's history (spec 4.4), each counted once even if two stations share it.
  const ids = (db.prepare('SELECT id FROM stations').all() as { id: number }[]).map((r) => r.id);
  const uuids = [...new Set(ids.flatMap((id) => stationUuids(db, id)))];
  const earned = earnedBetween(db, uuids, prev, latest);
  return { earnedYesterday: Math.round(earned * 100) / 100, dayStart: settings.dayStart(), online: o.kpis.online, total: o.kpis.total };
}

/** Session provider chosen by the `session_provider` setting at every call (hot swap, no restart). */
export class SwitchingProvider implements SessionProvider {
  private cached: { key: string; p: SessionProvider } | null = null;

  constructor(
    private settings: SettingsService,
    private make: { manual: () => SessionProvider; cdp: (url: string) => SessionProvider } = {
      manual: () => new ManualCookieProvider(() => settings.cookie()),
      cdp: (url) => new ChromeCdpProvider(url),
    },
  ) {}

  private current(): SessionProvider {
    const kind = this.settings.providerKind();
    const url = this.settings.cdpUrl() ?? DEFAULT_CDP_URL;
    const key = kind === 'chrome-cdp' ? `cdp:${url}` : 'manual';
    if (this.cached?.key !== key) this.cached = { key, p: kind === 'chrome-cdp' ? this.make.cdp(url) : this.make.manual() };
    return this.cached.p;
  }

  fetchDevices(): Promise<EarnappDevice[]> { return this.current().fetchDevices(); }
  health(): Promise<SessionHealth> { return this.current().health(); }
}

/** Telegram send using the current token/chat from settings; a no-op while Telegram is not configured. */
export function telegramSender(settings: SettingsService, fetchImpl?: FetchLike): (text: string) => Promise<void> {
  return async (text) => {
    const t = settings.telegram();
    if (!t) return;
    await new TelegramClient(t.token, t.chatId, fetchImpl).send(text);
  };
}

/** Returns a runner that executes jobs one at a time, in call order (a failed job does not block later ones). */
export function serialize(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>) => {
    const p = tail.then(job, job);
    tail = p.catch(() => {});
    return p;
  };
}

/** Milliseconds from `now` until the next occurrence of `hour`:00 server-local time (strictly in the future). */
export function msUntilNextLocal(hour: number, now: number): number {
  const d = new Date(now);
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime() - now;
}

/** Runs `fn` every day at `hour`:00 local time via a setTimeout chain (DST-safe). Returns a cancel function. */
export function scheduleDaily(hour: number, fn: () => unknown, now: () => number = Date.now): () => void {
  let timer: NodeJS.Timeout;
  const arm = () => {
    timer = setTimeout(() => {
      try { void Promise.resolve(fn()).catch(() => {}); } catch { /* keep the chain alive */ }
      arm();
    }, msUntilNextLocal(hour, now()));
  };
  arm();
  return () => clearTimeout(timer);
}

/**
 * RepairController `run`: one preset on one station through the audited dispatcher (audit action
 * auto_repair / manual_repair naming the station, preset and command id; result in the command
 * history); throws on failure.
 */
export function makeRepairRun(deps: DispatchDeps): (station: string, preset: Preset, mode?: RepairMode) => Promise<void> {
  return async (station, preset, mode = 'auto') => {
    const auditAction = mode === 'manual' ? 'manual_repair' : 'auto_repair';
    for await (const item of dispatch([station], { kind: 'preset', name: preset }, { auditAction }, deps)) {
      const r = item.result;
      if ('error' in r) throw new Error(r.error);
      if (r.exit_code !== 0) throw new Error(`exit ${r.exit_code}: ${r.stderr.slice(0, 200)}`);
    }
  };
}

export const MASS_OUTAGE_MIN = 5;
export const MASS_OUTAGE_WINDOW_MS = 2 * 60_000;

export interface TrackerDeps {
  db: Database;
  settings: SettingsService;
  alerts: { report(station: string, status: Status | 'ok', cause?: Cause): void; sessionExpired(): void };
  repair: { onDisconnected(station: string, cause: Cause): Promise<Outcome>; onRecovered(station: string): void };
  live: { broadcast(msg: LiveMessage): void };
  state: RuntimeState;
  now?: () => number;
  log?: (msg: string) => void;
  /** Audit sink for auto-repair decisions (station, cause, outcome). */
  audit?: (a: Audit) => void;
  /** Server start time: for STARTUP_GRACE_MS after it, offline is neither recorded nor alerted (agents are still reconnecting). */
  startedAt?: number;
}

export const STARTUP_GRACE_MS = 90_000;

const isBad = (s: Status) => s === 'disconnected' || s === 'offline';

/**
 * Detects station status transitions (run after every poll and on a short interval for
 * offline detection) and fans them out: outage record, Telegram alerts, auto repair, live feed.
 */
export class StatusTracker {
  private prev = new Map<string, { status: Status; since: number; cause?: Cause; from?: Status | null }>();
  /** Stations whose bad alert / auto repair was held back by maintenance mode (episode still open). */
  private suppressed = new Set<string>();
  private now: () => number;

  constructor(private d: TrackerDeps) {
    this.now = d.now ?? Date.now;
    // `prev` is in memory only: seed it from outages still open in the DB, so a station that was
    // already bad before a restart is not alerted / repaired again as if it were new.
    try {
      const open = d.db.prepare(`SELECT s.name, o.from_ts f, o.cause, o.kind FROM outages o JOIN stations s ON s.id=o.station_id
        WHERE o.to_ts IS NULL ORDER BY o.from_ts`).all() as { name: string; f: number; cause: Cause | null; kind: string | null }[];
      for (const o of open) {
        this.prev.set(o.name, { status: o.kind === 'disconnected' ? 'disconnected' : 'offline', since: o.f, cause: o.cause ?? undefined, from: null });
        // A restart during maintenance must not lose the "alert owed after maintenance" marker.
        if (d.settings.inMaintenance(o.name, this.now())) this.suppressed.add(o.name);
      }
    } catch (e) { this.log(`status tracking: seeding from open outages failed: ${(e as Error).message}`); }
  }

  /** A deleted station (bus `station_deleted`): drop its status, suppressed episode and repair outcome. */
  forget(name: string): void {
    this.prev.delete(name);
    this.suppressed.delete(name);
    this.d.state.repair.delete(name);
  }

  /** True while the tracker holds state for `name` (tests). */
  tracks(name: string): boolean {
    return this.prev.has(name) || this.suppressed.has(name);
  }

  private inGrace(now: number): boolean {
    return this.d.startedAt !== undefined && now - this.d.startedAt < STARTUP_GRACE_MS;
  }

  /** Resolves once the auto-repair decisions triggered by this evaluation have settled. */
  async evaluate(): Promise<void> {
    const now = this.now();
    const session = this.d.settings.session();
    if (session.status === 'expired') this.d.alerts.sessionExpired();
    const fresh = session.status === 'valid';
    const pending: Promise<void>[] = [];
    const states = loadStationStates(this.d.db, now, this.d.settings.idleCycles(), fresh);
    // Stations that no longer exist (deleted) are forgotten, never alerted or repaired.
    const known = new Set(states.map((s) => s.name));
    for (const name of new Set([...this.prev.keys(), ...this.suppressed])) if (!known.has(name)) this.forget(name);
    // Phase 1: record every transition of this evaluation first, so massOutage() (consulted by
    // RepairController.onDisconnected) sees the complete picture of a simultaneous outage.
    const changes: { name: string; from: Status | null; to: Status; cause?: Cause }[] = [];
    const grace = this.inGrace(now);
    for (const s of states) {
      if (!s.last) continue; // never sampled: no outage, nothing to report
      if (grace && s.status === 'offline') continue; // agents back off up to 30 s after a restart: not an outage yet
      let cause: Cause | undefined;
      try {
        recordTransition(this.d.db, s.id, s.status, now, s.uptimeResets, s.fromTs, !fresh);
        if (isBad(s.status)) {
          const o = this.d.db.prepare('SELECT cause FROM outages WHERE station_id=? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1').get(s.id) as { cause: Cause | null } | undefined;
          cause = o?.cause ?? undefined;
        }
      } catch (e) {
        this.log(`status tracking: outage update failed for ${s.name}: ${(e as Error).message}`);
      }
      const before = this.prev.get(s.name);
      if (before?.status === s.status) {
        before.cause = cause; // re-diagnosed (agent events replayed after a reconnect)
        continue;
      }
      this.prev.set(s.name, { status: s.status, since: now, cause, from: before?.status ?? null });
      if (!before && !isBad(s.status)) continue; // first sight of a healthy station
      changes.push({ name: s.name, from: before?.status ?? null, to: s.status, cause });
    }
    // Phase 2: fan out. During maintenance the live feed and outage records continue, but Telegram
    // alerts and auto repair are held back (and remembered in `suppressed`).
    const changed = new Set<string>();
    for (const c of changes) {
      changed.add(c.name);
      this.d.live.broadcast({ type: 'status_change', station: c.name, from: c.from, to: c.to, ...(c.cause ? { cause: c.cause } : {}), ts: now });
      if (isBad(c.to)) {
        if (this.d.settings.inMaintenance(c.name, now)) { this.suppressed.add(c.name); continue; }
        this.suppressed.delete(c.name);
        this.d.alerts.report(c.name, c.to, c.cause);
        if (c.to === 'disconnected') pending.push(this.repair(c.name, c.cause ?? 'unknown'));
      } else if (c.from !== null && isBad(c.from)) {
        this.d.state.repair.delete(c.name);
        // An episode whose bad alert was suppressed gets no "recovered" alert either.
        if (!this.suppressed.delete(c.name)) this.d.alerts.report(c.name, 'ok');
        this.d.repair.onRecovered(c.name);
      }
    }
    // Maintenance ended (expiry or DELETE) for a station that is still bad: alert + repair, once, as if new.
    for (const name of [...this.suppressed]) {
      const cur = this.prev.get(name);
      if (!cur || !isBad(cur.status)) { this.suppressed.delete(name); continue; }
      if (changed.has(name) || this.d.settings.inMaintenance(name, now)) continue;
      this.suppressed.delete(name);
      this.d.alerts.report(name, cur.status, cur.cause);
      if (cur.status === 'disconnected') pending.push(this.repair(name, cur.cause ?? 'unknown'));
    }
    await Promise.all(pending);
  }

  private async repair(name: string, cause: Cause): Promise<void> {
    try {
      const outcome = await this.d.repair.onDisconnected(name, cause);
      try { this.d.audit?.({ action: 'auto_repair', detail: { station: name, cause, outcome } }); } catch (e) { this.log(`status tracking: audit failed: ${(e as Error).message}`); }
      const cur = this.prev.get(name);
      if (cur && isBad(cur.status)) this.d.state.repair.set(name, outcome);
    } catch (e) {
      this.log(`status tracking: repair failed for ${name}: ${(e as Error).message}`);
    }
  }

  /**
   * Site-wide outage: >= 5 stations went bad within the last 2 minutes either with cause
   * link_down/dns_fail, or by going offline / coming back from offline still bad, whatever
   * the cause (when the internet is down the agents cannot report why).
   */
  massOutage(): boolean {
    const t = this.now() - MASS_OUTAGE_WINDOW_MS;
    let n = 0;
    for (const v of this.prev.values()) {
      if (!isBad(v.status) || v.since < t) continue;
      if (v.cause === 'link_down' || v.cause === 'dns_fail' || v.status === 'offline' || v.from === 'offline') n++;
    }
    return n >= MASS_OUTAGE_MIN;
  }

  private log(msg: string): void { (this.d.log ?? ((m) => console.error(m)))(msg); }
}

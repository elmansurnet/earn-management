import type { Database } from 'better-sqlite3';
import type { Bus } from '../bus.js';
import { deriveStatus, OFFLINE_AFTER_MS } from '../status.js';
import { recordTransition } from '../analytics/outages.js';
import { SessionExpiredError, type SessionProvider } from './session.js';

export class Poller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private db: Database,
    private provider: SessionProvider,
    private bus: Bus,
    private opts: { intervalMs: number },
    private now: () => number = Date.now,
    private log: (msg: string, err: unknown) => void = (m, e) => console.error(m, e instanceof Error ? e.message : e),
  ) {}

  private setStatus(status: 'valid' | 'expired' | 'error', ts: number): void {
    const up = this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    this.db.transaction(() => {
      up.run('earnapp_session_status', status);
      up.run('earnapp_session_checked_at', String(ts));
    })();
  }

  private updateOutages(now: number, fresh: boolean): void {
    const get = (k: string) => (this.db.prepare('SELECT value v FROM settings WHERE key=?').get(k) as { v: string } | undefined)?.v;
    const idleMin = Number(get('idle_threshold_min'));
    const idleThresholdMs = (Number.isFinite(idleMin) && idleMin > 0 ? idleMin : 90) * 60_000;
    const stations = this.db.prepare('SELECT id, earnapp_uuid u FROM stations WHERE earnapp_uuid IS NOT NULL').all() as { id: number; u: string }[];
    const samples = this.db.prepare('SELECT ts, uptime_s, earnapp_active a FROM samples WHERE station_id=? ORDER BY ts DESC LIMIT 2');
    const snaps = this.db.prepare('SELECT ts, earned, uptime_ms FROM earn_snapshots WHERE uuid=? ORDER BY ts DESC');
    for (const st of stations) {
      try {
      const [last, prev] = samples.all(st.id) as { ts: number; uptime_s: number | null; a: number | null }[];
      const sn = snaps.all(st.u) as { ts: number; earned: number | null; uptime_ms: number | null }[];
      if (!last) continue;
      let since = 0;
      if (sn.length) {
        let oldest = sn[0].ts;
        for (const r of sn) { if (r.earned !== sn[0].earned) break; oldest = r.ts; }
        since = sn[0].ts - oldest;
      }
      const status = deriveStatus({
        now, lastSampleTs: last?.ts ?? null, earnappActive: !!last?.a,
        dashUptimeMs: !fresh ? [] : sn.slice(0, 2).map((r) => r.uptime_ms ?? -1), earnedUnchangedMs: since, idleThresholdMs,
      });
      const resets = !!last && !!prev && last.uptime_s != null && prev.uptime_s != null && last.uptime_s < prev.uptime_s;
      const fromTs = status === 'offline' ? Math.min(now, last.ts + OFFLINE_AFTER_MS) : now;
      recordTransition(this.db, st.id, status, now, resets, fromTs, !fresh);
      } catch (e) {
        this.log(`outage tracking failed for station ${st.id}`, e);
      }
    }
  }

  private safeOutages(ts: number, fresh: boolean): void {
    try { this.db.transaction(() => this.updateOutages(ts, fresh))(); } catch (e) { this.log('outage tracking failed', e); }
  }

  async pollOnce(): Promise<void> {
    const ts = this.now();
    let devices;
    try {
      devices = await this.provider.fetchDevices();
    } catch (e) {
      this.setStatus(e instanceof SessionExpiredError ? 'expired' : 'error', ts);
      this.safeOutages(ts, false);
      return;
    }
    const mapped = new Set(
      (this.db.prepare('SELECT earnapp_uuid u FROM stations WHERE earnapp_uuid IS NOT NULL').all() as { u: string }[]).map((r) => r.u),
    );
    const ins = this.db.prepare(
      'INSERT OR REPLACE INTO earn_snapshots(uuid, ts, earned, uptime_ms, ips_json) VALUES (?,?,?,?,?)');
    const unmappedTitles: string[] = [];
    let n = 0;
    this.db.transaction(() => {
      for (const d of devices) {
        if (!mapped.has(d.uuid)) { unmappedTitles.push(d.title); continue; }
        ins.run(d.uuid, ts, d.earned, d.uptime, JSON.stringify(d.ips));
        n++;
      }
      this.setStatus('valid', ts);
    })();
    this.safeOutages(ts, true);
    this.bus.emit('poll', { ts, mapped: n, unmapped: unmappedTitles.length, unmappedTitles });
  }

  private tick(): void {
    if (this.running) return;
    this.running = true;
    this.pollOnce().catch(() => {}).finally(() => { this.running = false; });
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.opts.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
